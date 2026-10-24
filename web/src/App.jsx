import React, { useEffect, useState } from 'react';
import { api, setToken, setCachedUser, cachedUser, setUnauthorizedHandler } from './api.js';
import { useTheme } from './utils.js';
import Login from './views/Login.jsx';
import Browser from './views/Browser.jsx';
import { Toaster, toast } from './components/Common.jsx';

export default function App() {
  const [user, setUser] = useState(cachedUser());
  const [site, setSite] = useState({ name: 'FileNest' });
  const [booting, setBooting] = useState(true);
  const [theme, setTheme] = useTheme();

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setToken(null);
      setCachedUser(null);
      setUser(null);
    });

    let alive = true;
    (async () => {
      try {
        const cfg = await api.config();
        if (alive && cfg?.site) setSite(cfg.site);
      } catch {
        /* 使用默认站点信息 */
      }
      try {
        const data = await api.me();
        if (!alive) return;
        setUser(data.user);
        setSite(data.site);
        setCachedUser(data.user);
      } catch {
        if (alive) setUser(null);
      } finally {
        if (alive) setBooting(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const handleAuth = async (nextUser) => {
    setUser(nextUser);
    setCachedUser(nextUser);
    try {
      const data = await api.me();
      setSite(data.site);
      setUser(data.user);
    } catch {
      /* 忽略 */
    }
  };

  const handleLogout = () => {
    setToken(null);
    setCachedUser(null);
    setUser(null);
    toast('已退出登录');
  };

  const handleUserUpdate = (nextUser) => {
    setUser(nextUser);
    setCachedUser(nextUser);
  };

  if (booting) {
    return (
      <div className="auth-screen">
        <div className="auth-aurora" />
        <div style={{ position: 'relative', display: 'grid', placeItems: 'center', gap: 14 }}>
          <div className="spinner" style={{ width: 26, height: 26, borderWidth: 3 }} />
          <div style={{ fontSize: 12.5, color: 'var(--text-3)' }}>正在连接…</div>
        </div>
      </div>
    );
  }

  return (
    <>
      {user ? (
        <Browser
          user={user}
          site={site}
          onLogout={handleLogout}
          theme={theme}
          setTheme={setTheme}
          onUserUpdate={handleUserUpdate}
        />
      ) : (
        <Login onAuth={handleAuth} site={site} />
      )}
      <Toaster />
    </>
  );
}
