window.__ModuleLoader__.load({
  id: 'dsh-agent-command-center',
  factory(require) {
    const { createElement: h, useState, useEffect } = require('react');
    const origin = 'http://127.0.0.1:17788';
    const web101 = location.origin === 'http://127.0.0.1:3081';
    const type = 'agent-command-center';
    const title = 'Agent 指挥中心';

    function Dashboard({ scope, visible }) {
      const [attempt, reload] = useState(0);
      const [failed, setFailed] = useState(false);
      const { sessionId } = scope;
      useEffect(() => {
        if (!visible || !sessionId) return;
        const timer = setTimeout(() => setFailed(true), 10000);
        function ready(event) {
          if (event.origin !== origin || event.data?.kind !== 'bridge-panel-ready'
              || event.data.sessionId !== sessionId) return;
          clearTimeout(timer);
          setFailed(false);
        }
        window.addEventListener('message', ready);
        return () => {
          clearTimeout(timer);
          window.removeEventListener('message', ready);
        };
      }, [sessionId, attempt, visible]);
      if (!visible || !sessionId) return null;
      return h('div', { style: { height: '100%', display: 'flex', flexDirection: 'column' } },
        failed && h('button', { type: 'button', onClick() { setFailed(false); reload(attempt + 1); } },
          '指挥中心没有响应，点击重连'),
        h('iframe', {
          key: sessionId + ':' + attempt, title, src: origin + '/?dashboard=1&embed=' + (web101 ? '101-dsh' : 'dsh'),
          style: { border: 0, width: '100%', flex: 1, minHeight: 0 },
          allow: 'clipboard-write', referrerPolicy: 'no-referrer',
          onLoad(event) {
            event.currentTarget.contentWindow.postMessage({ kind: 'dsh-conversation', sessionId }, origin);
          }
        }));
    }

    function apply(ctx) {
      if (!web101 && (location.protocol !== 'dsh-app:' || location.host !== 'app')) return;
      const sidebar = ctx.get('betterSidebar');
      ctx.effect(() => sidebar.registerTab({ id: type, title, single: true, component: Dashboard }));
      ctx.effect(() => {
        let last;
        const follow = () => {
          const { sessionId } = sidebar.getSnapshot();
          if (last === sessionId) return;
          last = sessionId;
          if (sessionId) sidebar.openTab({ type, title }, { sessionId });
        };
        const unsubscribe = sidebar.subscribeState(follow);
        follow();
        return unsubscribe;
      });
    }
    return { inject: ['betterSidebar'], apply };
  }
});
