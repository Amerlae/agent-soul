window.__ModuleLoader__.load({
  id: '@local/agent-soul-decay',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const PANEL_ID = 'starmap';

    // apply(ctx) 时把布局接口存下来，页面里那个"返回对话"按钮要用
    let layout = null;

    // 侧栏那一行的图标：一颗带光晕的小球
    function StarMapIcon() {
      return h('svg', {
        width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true,
      },
        h('circle', { cx: 12, cy: 12, r: 7.2, opacity: 0.9 }),
        h('circle', { cx: 12, cy: 12, r: 3.1, opacity: 0.7 }),
        h('circle', { cx: 7.4, cy: 8.1, r: 1.05, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 16.6, cy: 14.4, r: 0.9, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 14.8, cy: 6.6, r: 0.75, fill: 'currentColor', stroke: 'none' }),
      );
    }

    // 放在左下角：右上角是窗口的缩小/全屏/关闭，放那儿既难点也会挡住。
    const backButton = {
      position: 'absolute', left: 18, bottom: 18, zIndex: 9,
      display: 'inline-flex', alignItems: 'center', gap: 6,
      padding: '10px 16px', borderRadius: 999, cursor: 'pointer',
      border: '1px solid rgba(160,175,255,.42)',
      background: 'rgba(12,15,26,.82)', color: '#e6eaff',
      font: '14px/1.2 system-ui, "PingFang SC", "Microsoft YaHei", sans-serif',
      backdropFilter: 'blur(10px)', boxShadow: '0 6px 22px rgba(0,0,0,.45)',
    };

    // 主区那一页：取一张带钥匙的地址，铺满整块
    function StarMapPage() {
      const [src, setSrc] = React.useState('');
      const [error, setError] = React.useState('');

      React.useEffect(() => {
        let alive = true;
        (async () => {
          try {
            const response = await fetch('/starmap/entry', { cache: 'no-store', headers: { accept: 'application/json' } });
            if (!response.ok) throw new Error('取不到星图入口（' + response.status + '）');
            const body = await response.json();
            if (alive) setSrc(body.url);
          } catch (cause) {
            if (alive) setError(String(cause?.message || cause));
          }
        })();
        return () => { alive = false; };
      }, []);

      const goBack = () => {
        try { layout?.selectPanel?.(null); } catch { /* 没接口就靠侧栏切回会话 */ }
      };

      return h('div', { style: { position: 'absolute', inset: 0, background: '#05060c' } },
        h('button', { type: 'button', style: backButton, onClick: goBack, title: '回到对话' }, '← 返回对话'),
        error
          ? h('div', { style: { padding: 24, paddingTop: 64, opacity: 0.85, fontSize: 14, color: '#dfe4ff' } }, error)
          : (src
            ? h('iframe', {
              src,
              title: '记忆星图',
              style: { display: 'block', width: '100%', height: '100%', border: 0 },
            })
            : h('div', { style: { padding: 24, paddingTop: 64, opacity: 0.6, fontSize: 14, color: '#dfe4ff' } }, '正在打开星图…')),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // 布局接口用软依赖取，取不到就让按钮自己失效，绝不能让整个插件挂掉
        try {
          ctx.inject(['layout'], (scoped) => {
            try { layout = scoped.layout ?? null; } catch { layout = null; }
            return () => { layout = null; };
          });
        } catch { layout = null; }

        // 侧栏导航里加一行“记忆星图”
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 36,
          label: () => '记忆星图',
        }, StarMapIcon));

        // 点这行时，主区显示这一页（main 的 keyed slot，key 和上面的 id 一致）
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, StarMapPage));
      },
    };
  },
});

// build-mark: 22:36
