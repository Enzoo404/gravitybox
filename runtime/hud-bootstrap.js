import { normalizeHudLocale } from './hud-i18n.js';

const HUD_BOOT_ALLOWED_ROUTE =
  /^(?:\/|\/(?:feeds|history|sidecars|customizations|automations|settings|settings-standalone|terminal-standalone|new-project|multi|artifact|s|chatski-connect)(?:\/.*)?|\/c(?:\/|\/(?:[0-9a-f-]{36}|_new)(?:\/.*)?)?|\/(?:forked|view|battle)\/.*)$/i;
const HUD_BOOT_RESTRICTED_ROUTE = /^\/(?:onboarding|oauth|auth|login|sign-in|api|browser|preview)(?:\/|$)/i;

export function isHudRouteAllowedNow(boot) {
  if (typeof location === 'undefined') return true;
  const pathname = location.pathname || '/';
  if (boot?.path === '/fixture') return pathname === '/fixture';
  if (HUD_BOOT_RESTRICTED_ROUTE.test(pathname)) return false;
  return HUD_BOOT_ALLOWED_ROUTE.test(pathname);
}

export function resolveHudBootContext() {
  try {
    if (typeof window !== 'undefined' && window.self !== window.top) return { allowed: false };
  } catch {
    return { allowed: false };
  }
  const hudBoot = globalThis.__GRAVITYBOX_HUD_BOOT__;
  const engineBoot = globalThis.__GRAVITYBOX_BOOT__;

  if (hudBoot !== undefined) {
    if (!hudBoot || typeof hudBoot !== 'object') return { allowed: false };
    if (typeof location !== 'undefined') {
      if (hudBoot.origin && location.origin !== hudBoot.origin) return { allowed: false };
      if (hudBoot.path === '/fixture' && location.pathname !== '/fixture') return { allowed: false };
      if (!isHudRouteAllowedNow(hudBoot)) return { allowed: false };
    }
    const runtimeIdSig = typeof hudBoot.runtimeId === 'string' && hudBoot.runtimeId ? hudBoot.runtimeId : 'runtime';
    const initialLang = normalizeHudLocale(
      hudBoot.locale || globalThis.__GRAVITYBOX_ENGINE_V1__?.getLanguageMode?.() || 'zh-Hans'
    );
    return {
      allowed: true,
      boot: hudBoot,
      bootKey: '__GRAVITYBOX_HUD_BOOT__',
      standalone: hudBoot.standalone === true,
      initialEnabled: hudBoot.hudEnabled !== false,
      initialLang,
      runtimeIdSig,
    };
  }

  if (engineBoot !== undefined) {
    if (!globalThis.__GRAVITYBOX_ENGINE_V1__) return { allowed: false };
    const runtimeIdSig = typeof engineBoot.runtimeId === 'string' && engineBoot.runtimeId ? engineBoot.runtimeId : 'runtime';
    const initialLang = normalizeHudLocale(
      engineBoot.locale || globalThis.__GRAVITYBOX_ENGINE_V1__?.getLanguageMode?.() || 'zh-Hans'
    );
    return {
      allowed: true,
      boot: engineBoot,
      bootKey: '__GRAVITYBOX_BOOT__',
      standalone: false,
      initialEnabled: engineBoot.hudEnabled !== false,
      initialLang,
      runtimeIdSig,
    };
  }

  if (typeof document !== 'undefined' && !document.body) return { allowed: false };
  return {
    allowed: true,
    boot: undefined,
    bootKey: '',
    standalone: false,
    initialEnabled: true,
    initialLang: normalizeHudLocale(globalThis.__GRAVITYBOX_ENGINE_V1__?.getLanguageMode?.() || 'zh-Hans'),
    runtimeIdSig: 'runtime',
  };
}

export function createHudStandaloneGuards(hudApi, initialBoot) {
  let active = false;
  let bootRef = initialBoot;
  let routeExcluded = false;
  let routeTimer = null;

  function reportWindowFocus() {
    try {
      if (globalThis.__GRAVITYBOX_ENGINE_V1__) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      if (typeof globalThis.__gravityboxWindowFocus === 'function') {
        globalThis.__gravityboxWindowFocus(String(Date.now()));
      }
    } catch {}
  }

  function handleVisibilityFocus() {
    if (typeof document === 'undefined' || !document.hidden) reportWindowFocus();
  }

  function checkRoute(force = false) {
    if (!active) return;
    const excluded = !isHudRouteAllowedNow(bootRef);
    if (excluded === routeExcluded && !force) return;
    routeExcluded = excluded;
    try {
      hudApi.setRouteExcluded?.(excluded);
    } catch {}
  }

  const onRouteEvent = () => checkRoute(false);

  function start() {
    if (active) {
      checkRoute(true);
      return;
    }
    active = true;
    try {
      globalThis.__GRAVITYBOX_OBS_FOCUS_DISPOSE__?.();
      if (typeof window !== 'undefined') {
        window.addEventListener('focus', reportWindowFocus, true);
        window.addEventListener('popstate', onRouteEvent);
        window.addEventListener('hashchange', onRouteEvent);
      }
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', handleVisibilityFocus, true);
      }
      routeTimer = setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return;
        checkRoute(false);
      }, 1500);
      if (typeof routeTimer?.unref === 'function') routeTimer.unref();
    } catch {}
    checkRoute(true);
  }

  function stop() {
    if (!active) return;
    active = false;
    if (routeTimer !== null) {
      clearInterval(routeTimer);
      routeTimer = null;
    }
    try {
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', reportWindowFocus, true);
        window.removeEventListener('popstate', onRouteEvent);
        window.removeEventListener('hashchange', onRouteEvent);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityFocus, true);
      }
    } catch {}
  }

  return {
    setStandalone(enabled, nextBoot) {
      if (nextBoot !== undefined) bootRef = nextBoot;
      if (enabled) start();
      else stop();
      return active;
    },
    isStandalone() {
      return active;
    },
    dispose() {
      stop();
    },
  };
}
