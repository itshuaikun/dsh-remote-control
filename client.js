/**
 * dsh-remote-control — browser half.
 *
 * Adds a "远程控制" section to Settings with remote tunnel status, a stable
 * /go login link, and enable/disable controls.
 */
(function () {
  if (typeof window === 'undefined' || !window.__ModuleLoader__) return;

  window.__ModuleLoader__.load({
    id: 'dsh-remote-control',
    factory(require) {
      const React = require('react');
      const { useCallback, useEffect, useRef, useState } = React;

      const API_BASE = new URL('dsh-remote/', document.baseURI);

      async function call(action, method) {
        const res = await fetch(new URL(action, API_BASE), {
          method: method || 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { accept: 'application/json' },
        });
        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { /* ignore */ }
        if (!res.ok) {
          throw new Error((data && data.error) || text || ('HTTP ' + res.status));
        }
        return data;
      }

      const styles = {
        root: {
          display: 'flex', flexDirection: 'column', gap: '16px', width: '100%',
          fontSize: '13px', lineHeight: 1.5,
        },
        title: { margin: 0, fontSize: '18px', fontWeight: 600 },
        intro: { margin: 0, opacity: 0.7, fontSize: '12px' },
        card: {
          border: '0.5px solid color-mix(in srgb, currentColor 16%, transparent)',
          borderRadius: '12px', padding: '16px', display: 'flex',
          flexDirection: 'column', gap: '12px',
        },
        row: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' },
        label: { opacity: 0.7 },
        value: { display: 'inline-flex', alignItems: 'center', gap: '6px' },
        dot: (on) => ({
          width: '8px', height: '8px', borderRadius: '50%',
          background: on === null ? '#9ca3af' : on ? '#22c55e' : '#9ca3af',
          display: 'inline-block',
        }),
        linkRow: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
        code: {
          flex: '1 1 260px', minWidth: 0, overflowWrap: 'anywhere',
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          fontSize: '12px', padding: '8px 10px', borderRadius: '8px',
          border: '0.5px solid color-mix(in srgb, currentColor 14%, transparent)',
          background: 'color-mix(in srgb, currentColor 5%, transparent)',
        },
        btn: {
          appearance: 'none', border: '0.5px solid color-mix(in srgb, currentColor 22%, transparent)',
          background: 'transparent', color: 'inherit', borderRadius: '8px',
          padding: '6px 12px', fontSize: '12px', cursor: 'pointer',
          whiteSpace: 'nowrap',
        },
        primary: {
          appearance: 'none', border: 'none', background: '#2563eb', color: '#fff',
          borderRadius: '8px', padding: '8px 14px', fontSize: '12px',
          fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap',
        },
        actions: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
        error: { color: '#dc2626', fontSize: '12px', margin: 0 },
        note: {
          padding: '10px 12px', borderRadius: '8px', fontSize: '12px',
          border: '0.5px solid color-mix(in srgb, currentColor 16%, transparent)',
          background: 'color-mix(in srgb, currentColor 4%, transparent)',
          opacity: 0.85,
        },
      };

      function statusRow(label, on, text) {
        return React.createElement('div', { style: styles.row },
          React.createElement('span', { style: styles.label }, label),
          React.createElement('span', { style: styles.value },
            React.createElement('span', { style: styles.dot(on) }),
            text
          )
        );
      }

      function RemoteControlPanel() {
        const [status, setStatus] = useState(null);
        const [error, setError] = useState('');
        const [busy, setBusy] = useState(false);
        const [copied, setCopied] = useState(false);
        const alive = useRef(true);

        const refresh = useCallback(async () => {
          try {
            const data = await call('status', 'GET');
            if (alive.current) { setStatus(data); setError(''); }
          } catch (e) {
            if (alive.current) setError(e && e.message ? e.message : String(e));
          }
        }, []);

        useEffect(() => {
          alive.current = true;
          refresh();
          const timer = setInterval(refresh, 5000);
          return () => {
            alive.current = false;
            clearInterval(timer);
          };
        }, [refresh]);

        const toggle = useCallback(async () => {
          if (!status || busy) return;
          setBusy(true);
          setError('');
          try {
            const data = await call(status.enabled ? 'disable' : 'enable', 'POST');
            if (alive.current) setStatus(data);
          } catch (e) {
            if (alive.current) setError(e && e.message ? e.message : String(e));
          } finally {
            if (alive.current) setBusy(false);
          }
        }, [status, busy]);

        const copy = useCallback(async () => {
          if (!status || !status.stableUrl) return;
          try {
            await navigator.clipboard.writeText(status.stableUrl);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          } catch (e) {
            setError('复制失败: ' + (e && e.message ? e.message : String(e)));
          }
        }, [status]);

        const enabled = status ? status.enabled === true : false;
        const configured = status ? status.configured === true : false;

        return React.createElement('div', { style: styles.root },
          React.createElement('div', null,
            React.createElement('h2', { style: styles.title }, '远程控制'),
            React.createElement('p', { style: styles.intro }, '管理 Cloudflare 隧道与防休眠，让远程设备可以访问当前 Desktop Host。')
          ),
          error ? React.createElement('p', { style: styles.error, role: 'alert' }, error) : null,
          !status
            ? React.createElement('div', { style: styles.card }, '读取状态中...')
            : React.createElement(React.Fragment, null,
                React.createElement('div', { style: styles.card },
                  statusRow('Desktop Host', true, status.hostPort || '127.0.0.1:3080'),
                  statusRow('远程隧道', status.tunnelActive, status.tunnelActive ? '已开启' : '已关闭'),
                  statusRow('防休眠', status.inhibitActive, status.inhibitActive ? '已阻止' : '正常'),
                  statusRow('当前 Token', status.tokenAvailable, status.tokenAvailable ? '已生成' : '不可用')
                ),
                React.createElement('div', { style: styles.card },
                  React.createElement('div', { style: styles.row },
                    React.createElement('span', { style: styles.label }, '固定登录地址'),
                    React.createElement('span', { style: styles.intro }, '自动读取最新 token，不再手动粘贴')
                  ),
                  status.stableUrl
                    ? React.createElement('div', { style: styles.linkRow },
                        React.createElement('code', { style: styles.code }, status.stableUrl),
                        React.createElement('button', { style: styles.btn, type: 'button', onClick: copy }, copied ? '已复制' : '复制'),
                        React.createElement('button', { style: styles.btn, type: 'button', onClick: () => window.open(status.stableUrl, '_blank', 'noopener,noreferrer') }, '打开')
                      )
                    : React.createElement('p', { style: styles.note }, '尚未配置 Cloudflare 隧道。请先在终端运行 dsh-remote login 完成登录和隧道创建。')
                ),
                React.createElement('div', { style: styles.card },
                  React.createElement('div', { style: styles.row },
                    React.createElement('div', null,
                      React.createElement('div', { style: { fontWeight: 600 } }, '远程模式'),
                      React.createElement('div', { style: styles.intro }, enabled ? '远程设备可以通过公网地址访问此 Desktop。' : '当前隧道和防休眠均已关闭。')
                    ),
                    React.createElement('button', {
                      type: 'button',
                      style: configured ? styles.primary : styles.btn,
                      disabled: busy || !configured,
                      onClick: toggle,
                    }, busy ? '处理中...' : (enabled ? '关闭远程模式' : '开启远程模式'))
                  ),
                  !configured ? React.createElement('div', { style: styles.note }, '配置完成后刷新此页面；首次配置需要 Cloudflare 授权。') : null
                ),
                React.createElement('div', { style: styles.actions },
                  React.createElement('button', { style: styles.btn, type: 'button', onClick: refresh, disabled: busy }, '刷新状态')
                )
              )
        );
      }

      return {
        inject: ['slots'],
        apply(ctx) {
          ctx.slots.inject('settings.section', function () {
            return ctx.slots.register({
              name: 'settings.section',
              id: 'dsh-remote-control',
              order: 30,
              label: function () { return '远程控制'; },
            }, RemoteControlPanel);
          });
        },
      };
    },
  });
})();
