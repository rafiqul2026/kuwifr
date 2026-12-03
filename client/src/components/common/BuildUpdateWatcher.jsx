// client/src/components/common/BuildUpdateWatcher.jsx
//
// Keeps open tabs on the latest deploy. The app downloads its code once, so a
// tab opened before a deploy keeps running the old code until it is reloaded
// — members then see old screens (e.g. the Repurchase Store after the Product
// Store shipped). This checks, at most every few minutes and when the tab
// comes back into view, whether the live index.html points at a different
// main bundle. If it does, the next page change reloads the app, so nobody
// loses what they are typing mid-page.
import { useEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';

const CHECK_EVERY_MS = 5 * 60 * 1000;
const MAIN_BUNDLE_RE = /\/assets\/index-[A-Za-z0-9_-]+\.js/;

const currentBundle = () => {
  const el = document.querySelector('script[type="module"][src*="/assets/index-"]');
  const match = el && el.getAttribute('src').match(MAIN_BUNDLE_RE);
  return match ? match[0] : null;
};

const BuildUpdateWatcher = () => {
  const location = useLocation();
  const updateReady = useRef(false);
  const lastCheck = useRef(0);
  const firstRender = useRef(true);

  useEffect(() => {
    if (!import.meta.env.PROD) return undefined;
    const running = currentBundle();
    if (!running) return undefined;

    const check = async () => {
      if (updateReady.current || Date.now() - lastCheck.current < CHECK_EVERY_MS) return;
      lastCheck.current = Date.now();
      try {
        const res = await fetch(`/index.html?v=${Date.now()}`, { cache: 'no-store' });
        if (!res.ok) return;
        const live = (await res.text()).match(MAIN_BUNDLE_RE);
        if (live && live[0] !== running) updateReady.current = true;
      } catch {
        /* offline or blocked — try again later */
      }
    };

    const onVisible = () => {
      if (document.visibilityState === 'visible') check();
    };
    const timer = setInterval(check, CHECK_EVERY_MS);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  // Apply a found update on the next page change (not mid-page).
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    if (updateReady.current) {
      window.location.reload();
    }
  }, [location.pathname]);

  return null;
};

export default BuildUpdateWatcher;
