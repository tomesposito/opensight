(() => {
  // Queue initialization for the asynchronously loaded PostHog web SDK.
  const posthog = window.posthog = [];
  posthog._i = [['phc_ChCzy42tpAxHXuojJ3wFRTU68C6MbTN4DXNJqQuDPURr', {
    api_host: 'https://us.i.posthog.com',
    capture_pageview: true,
    capture_pageleave: false,
    autocapture: false,
    person_profiles: 'never',
    persistence: 'memory',
    disable_session_recording: true,
    disable_external_dependency_loading: true,
    advanced_disable_flags: true,
    before_send(event) {
      if (event.event !== '$pageview') return null;

      // Keep only the no-persistent-identifier event envelope and discard
      // SDK-added metadata. The referrer is reduced to its origin below,
      // so no referrer path (which could carry an identifier) is sent.
      const properties = event.properties;
      event.properties = {
        token: properties.token,
        distinct_id: properties.distinct_id,
        $process_person_profile: false,
        $current_url: properties.$current_url?.split(/[?#]/, 1)[0],
        $referrer: properties.$referrer?.match(/^https?:\/\/(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)(:\d+)?(?=[/?#]|$)/)?.[0],
      };
      return event;
    },
  }, 'posthog']];

  const script = document.createElement('script');
  script.src = 'https://us-assets.i.posthog.com/static/array.js';
  script.async = true;
  script.crossOrigin = 'anonymous';
  document.head.appendChild(script);
})();
