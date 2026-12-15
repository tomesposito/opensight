// OpenSight marketing site — tiny progressive enhancement.
// No framework. Hosted access is sent only on an explicit form submission.
(function () {
  'use strict';

  var form = document.querySelector('#access-request-form');
  if (form) {
    var button = form.querySelector('button[type="submit"]');
    var success = document.querySelector('#access-success');
    var error = document.querySelector('#access-error');
    var source = form.elements.hearAbout;
    function updatePrompt() {
      var hidden = source.value !== 'ai-assistant';
      form.querySelector('#access-prompt-field').hidden = hidden;
      form.elements.hearAboutPrompt.disabled = hidden;
    }
    source.addEventListener('change', updatePrompt);
    updatePrompt();
    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      if (button.disabled) return;
      button.disabled = true;
      form.setAttribute('aria-busy', 'true');
      success.hidden = true;
      error.hidden = true;
      try {
        var fields = new FormData(form);
        var body = { name: fields.get('name').trim(), email: fields.get('email').trim() };
        ['organization', 'note', 'hearAbout', 'hearAboutPrompt'].forEach(function (key) {
          var value = (fields.get(key) || '').trim();
          if (value) body[key] = value;
        });
        var response = await fetch('https://app.getopensight.org/api/access-requests', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          credentials: 'omit', body: JSON.stringify(body)
        });
        if (response.status !== 201) throw new Error('Access request was not received');
        form.reset();
        updatePrompt();
        success.hidden = false;
      } catch (_) {
        error.hidden = false;
      } finally {
        button.disabled = false;
        form.removeAttribute('aria-busy');
      }
    });
    // Keep submission disabled until the JSON handler is attached.
    button.disabled = false;
  }

  // Keep native controls until the chapter controls are ready. The HTML
  // alone never requests autoplay, including before motion preferences load.
  var tour = document.querySelector('.tour');
  if (tour && window.matchMedia && 'IntersectionObserver' in window) setupTour(tour);

  function setupTour(container) {
    var video = container.querySelector('video');
    var controls = container.querySelector('.tour-controls');
    var toggle = controls.querySelector('.tour-toggle');
    var expand = controls.querySelector('.tour-expand');
    var chapters = Array.from(controls.querySelectorAll('[data-start]'));
    var motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    var connection = navigator.connection;
    var inView = false;
    // null follows the browser preference. A button click takes priority.
    var requested = null;
    var failed = false;

    function showPoster() {
      if (failed) return;
      failed = true;
      controls.hidden = true;
      video.replaceWith(video.querySelector('img'));
      visibility.disconnect();
    }

    function playback() {
      if (failed) return;
      var automatic = !motion.matches && !(connection && connection.saveData);
      var play = requested === null ? automatic : requested;
      if (!inView || document.hidden || !play) {
        video.pause();
        return;
      }
      video.play().catch(function (error) {
        // An interrupted play (e.g. scrolling away) is safe to retry. If
        // the browser blocked autoplay, wait for an explicit user gesture.
        if (error.name !== 'AbortError') requested = false;
      });
    }

    function updateToggle() {
      toggle.classList.toggle('playing', !video.paused);
      toggle.setAttribute('aria-label', video.paused ? 'Play tour' : 'Pause tour');
    }

    function updateChapter() {
      if (!Number.isFinite(video.duration)) return;
      chapters.forEach(function (chapter, i) {
        var start = Number(chapter.dataset.start);
        var end = i + 1 < chapters.length ? Number(chapters[i + 1].dataset.start) : video.duration;
        var progress = (video.currentTime - start) / (end - start);
        if (video.currentTime >= start && video.currentTime < end) chapter.setAttribute('aria-current', 'step');
        else chapter.removeAttribute('aria-current');
        chapter.style.setProperty('--played', Math.min(100, Math.max(0, progress * 100)) + '%');
      });
    }

    var visibility = new IntersectionObserver(function (entries) {
      inView = entries[entries.length - 1].intersectionRatio >= 0.25;
      playback();
    }, { threshold: 0.25 });
    var sources = Array.from(video.querySelectorAll('source'));
    if (video.error || video.networkState === video.NETWORK_NO_SOURCE ||
        !sources.some(function (source) { return video.canPlayType(source.type); })) {
      showPoster();
      return;
    }
    video.addEventListener('error', showPoster);
    // When all <source> candidates fail, browsers can fire only source errors.
    sources[sources.length - 1].addEventListener('error', showPoster);
    video.addEventListener('play', updateToggle);
    video.addEventListener('pause', updateToggle);
    video.addEventListener('timeupdate', updateChapter);
    video.addEventListener('loadedmetadata', updateChapter);
    function togglePlayback() {
      requested = video.paused;
      playback();
    }
    toggle.addEventListener('click', togglePlayback);
    video.addEventListener('click', togglePlayback);
    chapters.forEach(function (chapter) {
      chapter.addEventListener('click', function () {
        video.currentTime = Number(chapter.dataset.start);
        requested = true;
        playback();
      });
    });

    if (document.fullscreenEnabled && container.requestFullscreen) {
      expand.hidden = false;
      expand.addEventListener('click', function () {
        if (document.fullscreenElement === container) document.exitFullscreen();
        else container.requestFullscreen().catch(function () { expand.hidden = true; });
      });
      document.addEventListener('fullscreenchange', function () {
        expand.setAttribute('aria-label', document.fullscreenElement === container ? 'Exit full screen' : 'Enter full screen');
      });
    } else if (video.webkitEnterFullscreen) {
      expand.hidden = false;
      expand.addEventListener('click', function () {
        if (video.readyState) video.webkitEnterFullscreen();
        else {
          video.addEventListener('loadedmetadata', function () { video.webkitEnterFullscreen(); }, { once: true });
          video.load();
        }
      });
    }
    function preferencesChanged() {
      if (requested !== false) requested = null;
      playback();
    }
    if (motion.addEventListener) motion.addEventListener('change', preferencesChanged);
    else motion.addListener(preferencesChanged);
    if (connection && connection.addEventListener) connection.addEventListener('change', preferencesChanged);
    document.addEventListener('visibilitychange', playback);
    video.controls = false;
    video.muted = true;
    controls.hidden = false;
    visibility.observe(container);
  }

  // Reveal sections/cards as they enter the viewport.
  var els = document.querySelectorAll('.card, .compat-grid > div, .terminal, .oss-inner');
  els.forEach(function (el) { el.classList.add('reveal'); });

  if (!('IntersectionObserver' in window)) {
    els.forEach(function (el) { el.classList.add('in'); });
    return;
  }
  var io = new IntersectionObserver(function (entries) {
    entries.forEach(function (entry) {
      if (entry.isIntersecting) {
        entry.target.classList.add('in');
        io.unobserve(entry.target);
      }
    });
  }, { threshold: 0.12 });
  els.forEach(function (el) { io.observe(el); });
})();
