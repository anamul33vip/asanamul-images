/* খেলো বাংলাদেশ — board behaviour: nav, and the slot meters filling. */
(function () {
  'use strict';

  var nav = document.getElementById('nav');
  var burger = document.getElementById('burger');
  var links = document.getElementById('navLinks');

  /* nav gets its hairline once the page has scrolled past the top */
  var sentinel = document.createElement('div');
  sentinel.setAttribute('aria-hidden', 'true');
  sentinel.style.cssText = 'position:absolute;top:0;left:0;width:1px;height:1px;pointer-events:none';
  document.body.prepend(sentinel);
  new IntersectionObserver(function (entries) {
    nav.classList.toggle('is-stuck', !entries[0].isIntersecting);
  }).observe(sentinel);

  /* mobile menu */
  function setMenu(open) {
    burger.setAttribute('aria-expanded', String(open));
    links.classList.toggle('is-open', open);
  }
  burger.addEventListener('click', function () {
    setMenu(burger.getAttribute('aria-expanded') !== 'true');
  });
  links.addEventListener('click', function (e) {
    if (e.target.closest('a')) setMenu(false);
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && burger.getAttribute('aria-expanded') === 'true') {
      setMenu(false);
      burger.focus();
    }
  });
  window.addEventListener('resize', function () {
    if (window.innerWidth > 900) setMenu(false);
  });

  /* slot meters: the one authored motion moment. The bars already show their
     value from CSS, so this only plays them in. */
  function fill(meter) {
    meter.classList.add('is-playing');
  }

  var hero = document.querySelector('.hero .meter');
  if (hero) fill(hero);

  var rows = document.querySelectorAll('.run .meter');
  if (rows.length) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry, i) {
        if (!entry.isIntersecting) return;
        setTimeout(fill.bind(null, entry.target), i * 90);
        io.unobserve(entry.target);
      });
    }, { threshold: 0.4 });
    rows.forEach(function (m) { io.observe(m); });
  }
})();
