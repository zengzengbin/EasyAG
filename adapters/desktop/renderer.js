const { installI18n } = require('../../features/i18n');
const { installContextWidget } = require('../../features/context-widget');
const { installPredictiveWidget } = require('../../features/predictive-widget');
const { currentConversationId } = require('../../features/conversation-context');

function rendererSource(dictionary, settings, binding, target = 'hub') {
  return `(() => {
    if (window !== window.top) return;
    const generation = (window.__easyagMountGeneration || 0) + 1;
    window.__easyagMountGeneration = generation;
    function mount() {
      if (window.__easyagMountGeneration !== generation) return;
      const send = event => {
        if (typeof window[${JSON.stringify(binding)}] === 'function') window[${JSON.stringify(binding)}](JSON.stringify(event));
      };
      const readCid = (win, doc) => (${currentConversationId.toString()})(win, doc, ${JSON.stringify(target)});
      ${target === 'ide' ? 'window.__easyagI18n?.dispose();' : `(${installI18n.toString()})(window, document, ${JSON.stringify(dictionary)}, ${settings.enableI18n});`}
      (${installContextWidget.toString()})(window, document, ${settings.enableContextMonitor === true}, send, readCid);
      (${installPredictiveWidget.toString()})(window, document, ${settings.enablePredictiveInput === true}, send, readCid);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
    else mount();
    try {
      return (window.__APP_CONFIG__ && window.__APP_CONFIG__.csrfToken)
        || (window.localStorage && window.localStorage.getItem && window.localStorage.getItem('agy_session_csrf_token'))
        || '';
    } catch { return ''; }
  })();`;
}

const disposeSource = 'window.__easyagMountGeneration = (window.__easyagMountGeneration || 0) + 1; window.__easyagI18n?.dispose(); window.__easyagContext?.dispose(); window.__easyagPredictive?.dispose();';
module.exports = { rendererSource, disposeSource };
