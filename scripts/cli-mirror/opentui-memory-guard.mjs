// 为 @mbears/opentui-core 安装运行时内存保护，修复 @zcode/tui 在长会话与高频流式输出下的
// 堆外原生内存泄漏和 Tree-sitter 并发高亮堆积，且不修改上游源码：
// 1. 缓存 SyntaxStyle.fromTheme（@zcode/tui 的 MarkdownText 每次 React 渲染都会调用，
//    原实现每次新建未销毁的 Zig 原生 SyntaxStyle，且新引用触发全部历史块重复重绘/高亮），
//    并为非缓存 SyntaxStyle 注册 FinalizationRegistry 兜底释放原生指针；
// 2. 合并 CodeRenderable.startHighlight 并发请求，避免流式输出在 Worker 队列堆积大量过期高亮任务；
// 3. 为 TreeSitterClient.highlightOnce 增加并发去重和有界 LRU 缓存，减少重复解析开销。

const PATCHED_SYMBOL = Symbol.for("@wormw/zcode-cli/opentui-memory-guard");
const IN_FLIGHT_HIGHLIGHT_SYMBOL = Symbol.for("@wormw/zcode-cli/code-renderable-highlight-in-flight");
const PENDING_HIGHLIGHT_SYMBOL = Symbol.for("@wormw/zcode-cli/code-renderable-highlight-pending");

const DEFAULT_MAX_CACHED_THEME_STYLES = 16;
const DEFAULT_MAX_HIGHLIGHT_CACHE_ENTRIES = 256;
const DEFAULT_MAX_HIGHLIGHT_CACHE_CHARS = 8192;

export function isOpenTuiMemoryGuardDisabled(env = process.env) {
  const raw = env?.ZCODE_OPENTUI_MEMORY_GUARD;
  if (typeof raw !== "string") return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "0" || normalized === "false" || normalized === "off";
}

function normalizeValueForKey(value, seen) {
  if (value === null || value === undefined) return value;
  const type = typeof value;
  if (type === "string" || type === "number" || type === "boolean") return value;
  if (type !== "object") return String(value);
  if (seen.has(value)) throw new Error("Circular theme value");
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => normalizeValueForKey(item, seen));
    }
    // 兼容 OpenTUI RGBA 等带有数值通道的对象
    if (
      typeof value.r === "number" &&
      typeof value.g === "number" &&
      typeof value.b === "number" &&
      typeof value.a === "number"
    ) {
      return [value.r, value.g, value.b, value.a];
    }
    const keys = Object.keys(value).sort();
    const normalized = {};
    for (const key of keys) {
      const entry = value[key];
      if (entry !== undefined) {
        normalized[key] = normalizeValueForKey(entry, seen);
      }
    }
    return normalized;
  } finally {
    seen.delete(value);
  }
}

export function serializeThemeRules(theme) {
  try {
    return JSON.stringify(normalizeValueForKey(theme, new WeakSet()));
  } catch {
    return undefined;
  }
}

function createSyntaxStyleFinalizer() {
  if (typeof FinalizationRegistry !== "function") return undefined;
  return new FinalizationRegistry((held) => {
    if (!held || held.destroyed) return;
    held.destroyed = true;
    try {
      held.lib?.destroySyntaxStyle?.(held.ptr);
    } catch {
      // 进程退出或原生库已卸载时忽略清理错误
    }
  });
}

function patchSyntaxStyle(SyntaxStyle, { maxCachedThemeStyles = DEFAULT_MAX_CACHED_THEME_STYLES } = {}) {
  if (!SyntaxStyle || typeof SyntaxStyle !== "function") return false;
  if (SyntaxStyle[PATCHED_SYMBOL]) return false;

  const origCreate = typeof SyntaxStyle.create === "function" ? SyntaxStyle.create : undefined;
  const origFromTheme = typeof SyntaxStyle.fromTheme === "function" ? SyntaxStyle.fromTheme : undefined;
  const proto = SyntaxStyle.prototype;
  const origDestroy = proto && typeof proto.destroy === "function" ? proto.destroy : undefined;
  const origRegisterStyle =
    proto && typeof proto.registerStyle === "function" ? proto.registerStyle : undefined;

  if (!origFromTheme && !origCreate) return false;

  const themeCache = new Map();
  const cacheKeysByStyle = new WeakMap();
  const finalizer = createSyntaxStyleFinalizer();
  const finalizerTokens = new WeakMap();
  let constructingFromTheme = false;

  const trackForFinalization = (style) => {
    if (!finalizer || !style || typeof style !== "object") return style;
    if (finalizerTokens.has(style)) return style;
    const ptr = style.stylePtr;
    const lib = style.lib;
    if (ptr == null || !lib || typeof lib.destroySyntaxStyle !== "function") return style;
    const token = { lib, ptr, destroyed: false };
    finalizerTokens.set(style, token);
    finalizer.register(style, token, token);
    return style;
  };

  const evictStyleFromCache = (style) => {
    const key = cacheKeysByStyle.get(style);
    if (key === undefined) return;
    if (themeCache.get(key) === style) {
      themeCache.delete(key);
    }
    cacheKeysByStyle.delete(style);
  };

  if (origCreate) {
    SyntaxStyle.create = function guardedCreate(...args) {
      return trackForFinalization(origCreate.apply(this, args));
    };
  }

  if (origDestroy) {
    proto.destroy = function guardedDestroy(...args) {
      evictStyleFromCache(this);
      const token = finalizerTokens.get(this);
      if (token) {
        token.destroyed = true;
        finalizer?.unregister(token);
        finalizerTokens.delete(this);
      }
      return origDestroy.apply(this, args);
    };
  }

  if (origRegisterStyle) {
    proto.registerStyle = function guardedRegisterStyle(...args) {
      // 如果外部调用方在 fromTheme 返回后手动修改了样式，将其移出共享缓存避免污染后续复用。
      if (!constructingFromTheme) {
        evictStyleFromCache(this);
      }
      return origRegisterStyle.apply(this, args);
    };
  }

  if (origFromTheme) {
    SyntaxStyle.fromTheme = function cachedFromTheme(theme, ...rest) {
      if (rest.length > 0 || !Array.isArray(theme)) {
        return trackForFinalization(origFromTheme.call(this, theme, ...rest));
      }
      const key = serializeThemeRules(theme);
      if (key === undefined) {
        return trackForFinalization(origFromTheme.call(this, theme));
      }
      const existing = themeCache.get(key);
      if (existing && !existing._destroyed) {
        // LRU 刷新
        themeCache.delete(key);
        themeCache.set(key, existing);
        return existing;
      }
      if (existing) {
        themeCache.delete(key);
        cacheKeysByStyle.delete(existing);
      }

      constructingFromTheme = true;
      let style;
      try {
        style = trackForFinalization(origFromTheme.call(this, theme));
      } finally {
        constructingFromTheme = false;
      }

      if (style && !style._destroyed && maxCachedThemeStyles > 0) {
        themeCache.set(key, style);
        cacheKeysByStyle.set(style, key);
        while (themeCache.size > maxCachedThemeStyles) {
          const oldestKey = themeCache.keys().next().value;
          const oldestStyle = themeCache.get(oldestKey);
          themeCache.delete(oldestKey);
          if (oldestStyle) cacheKeysByStyle.delete(oldestStyle);
        }
      }
      return style;
    };
  }

  SyntaxStyle[PATCHED_SYMBOL] = {
    getCacheSize: () => themeCache.size,
  };
  return true;
}

function patchCodeRenderable(CodeRenderable) {
  const proto = CodeRenderable?.prototype;
  if (!proto || typeof proto.startHighlight !== "function") return false;
  if (proto[PATCHED_SYMBOL]) return false;

  const origStartHighlight = proto.startHighlight;
  proto.startHighlight = function coalescedStartHighlight(...args) {
    if (this.isDestroyed) {
      return Promise.resolve();
    }
    if (this[IN_FLIGHT_HIGHLIGHT_SYMBOL]) {
      this[PENDING_HIGHLIGHT_SYMBOL] = true;
      return this[IN_FLIGHT_HIGHLIGHT_SYMBOL];
    }
    const run = (async () => {
      try {
        while (!this.isDestroyed) {
          this[PENDING_HIGHLIGHT_SYMBOL] = false;
          await origStartHighlight.apply(this, args);
          if (!this[PENDING_HIGHLIGHT_SYMBOL] || this.isDestroyed) {
            break;
          }
        }
      } finally {
        this[IN_FLIGHT_HIGHLIGHT_SYMBOL] = undefined;
        this[PENDING_HIGHLIGHT_SYMBOL] = false;
      }
    })();
    this[IN_FLIGHT_HIGHLIGHT_SYMBOL] = run;
    return run;
  };

  proto[PATCHED_SYMBOL] = true;
  return true;
}

function cloneHighlightResult(result) {
  if (!result || typeof result !== "object") return result;
  if (Array.isArray(result.highlights)) {
    return { ...result, highlights: result.highlights.slice() };
  }
  return { ...result };
}

function patchTreeSitterClient(
  TreeSitterClient,
  {
    maxHighlightCacheEntries = DEFAULT_MAX_HIGHLIGHT_CACHE_ENTRIES,
    maxHighlightCacheChars = DEFAULT_MAX_HIGHLIGHT_CACHE_CHARS,
  } = {},
) {
  const proto = TreeSitterClient?.prototype;
  if (!proto || typeof proto.highlightOnce !== "function") return false;
  if (proto[PATCHED_SYMBOL]) return false;

  const origHighlightOnce = proto.highlightOnce;
  const origClearCache = typeof proto.clearCache === "function" ? proto.clearCache : undefined;
  const origDestroy = typeof proto.destroy === "function" ? proto.destroy : undefined;
  const origHandleReset = typeof proto.handleReset === "function" ? proto.handleReset : undefined;

  const stateByClient = new WeakMap();
  const getState = (client) => {
    let state = stateByClient.get(client);
    if (!state) {
      state = {
        cache: new Map(),
        inFlight: new Map(),
      };
      stateByClient.set(client, state);
    }
    return state;
  };

  const resetClientState = (client) => {
    const state = stateByClient.get(client);
    if (!state) return;
    state.cache.clear();
    state.inFlight.clear();
  };

  proto.highlightOnce = function guardedHighlightOnce(content, filetype, ...rest) {
    if (
      rest.length > 0 ||
      typeof content !== "string" ||
      typeof filetype !== "string" ||
      filetype.length === 0
    ) {
      return origHighlightOnce.call(this, content, filetype, ...rest);
    }

    const state = getState(this);
    const cacheable = maxHighlightCacheEntries > 0 && content.length <= maxHighlightCacheChars;
    const key = `${filetype}\0${content}`;

    if (cacheable && state.cache.has(key)) {
      const cached = state.cache.get(key);
      state.cache.delete(key);
      state.cache.set(key, cached);
      return Promise.resolve(cloneHighlightResult(cached));
    }

    const inFlight = state.inFlight.get(key);
    if (inFlight) {
      return inFlight.then(cloneHighlightResult);
    }

    const promise = Promise.resolve(origHighlightOnce.call(this, content, filetype)).then(
      (result) => {
        if (
          cacheable &&
          result &&
          typeof result === "object" &&
          !result.error &&
          Array.isArray(result.highlights)
        ) {
          state.cache.set(key, result);
          while (state.cache.size > maxHighlightCacheEntries) {
            const oldestKey = state.cache.keys().next().value;
            state.cache.delete(oldestKey);
          }
        }
        return result;
      },
    );

    const tracked = promise.finally(() => {
      if (state.inFlight.get(key) === tracked) {
        state.inFlight.delete(key);
      }
    });
    state.inFlight.set(key, tracked);
    return tracked.then(cloneHighlightResult);
  };

  if (origClearCache) {
    proto.clearCache = function guardedClearCache(...args) {
      resetClientState(this);
      return origClearCache.apply(this, args);
    };
  }
  if (origDestroy) {
    proto.destroy = function guardedDestroy(...args) {
      resetClientState(this);
      return origDestroy.apply(this, args);
    };
  }
  if (origHandleReset) {
    proto.handleReset = function guardedHandleReset(...args) {
      resetClientState(this);
      return origHandleReset.apply(this, args);
    };
  }

  proto[PATCHED_SYMBOL] = true;
  return true;
}

export function installOpenTuiMemoryGuard(openTuiCore, options = {}) {
  const env = options.env ?? process.env;
  if (isOpenTuiMemoryGuardDisabled(env) || !openTuiCore || typeof openTuiCore !== "object") {
    return {
      installed: false,
      syntaxStyle: false,
      codeRenderable: false,
      treeSitterClient: false,
    };
  }
  const syntaxStyle = patchSyntaxStyle(openTuiCore.SyntaxStyle, options);
  const codeRenderable = patchCodeRenderable(openTuiCore.CodeRenderable);
  const treeSitterClient = patchTreeSitterClient(openTuiCore.TreeSitterClient, options);
  return {
    installed: syntaxStyle || codeRenderable || treeSitterClient,
    syntaxStyle,
    codeRenderable,
    treeSitterClient,
  };
}
