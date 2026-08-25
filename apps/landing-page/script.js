/* Landing page behaviour. No dependencies, because this site is served as flat files.
   Everything animated here moves opacity and transform only, so nothing in
   the page triggers layout while scrolling. */

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/* ---------------------------------------------------------------- mobile nav */

const menuBtn = document.querySelector('.menu-btn');
const navLinks = document.querySelector('.nav-links');

if (menuBtn && navLinks) {
  menuBtn.addEventListener('click', () => {
    const open = navLinks.classList.toggle('open');
    menuBtn.setAttribute('aria-expanded', String(open));
    menuBtn.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
  });

  // A tap on a link inside the panel navigates; leaving the panel latched open
  // means it is still there when the browser restores the page from bfcache.
  navLinks.addEventListener('click', (event) => {
    if (event.target.closest('a')) {
      navLinks.classList.remove('open');
      menuBtn.setAttribute('aria-expanded', 'false');
      menuBtn.setAttribute('aria-label', 'Open menu');
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && navLinks.classList.contains('open')) {
      navLinks.classList.remove('open');
      menuBtn.setAttribute('aria-expanded', 'false');
      menuBtn.setAttribute('aria-label', 'Open menu');
      menuBtn.focus();
    }
  });
}

/* ------------------------------------------------------------ header state */

const header = document.querySelector('.site-header');

if (header) {
  let ticking = false;
  const sync = () => {
    header.classList.toggle('scrolled', window.scrollY > 8);
    ticking = false;
  };
  sync();
  window.addEventListener(
    'scroll',
    () => {
      if (!ticking) {
        ticking = true;
        window.requestAnimationFrame(sync);
      }
    },
    { passive: true },
  );
}

/* --------------------------------------------------------------- reveals */

const revealed = document.querySelectorAll('[data-reveal]');

if (reduceMotion || !('IntersectionObserver' in window)) {
  revealed.forEach((el) => el.classList.add('is-in'));
} else {
  let delivered = false;

  const observer = new IntersectionObserver(
    (entries) => {
      delivered = true;
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        entry.target.classList.add('is-in');
        observer.unobserve(entry.target);
      });
    },
    { threshold: 0.12, rootMargin: '0px 0px -8% 0px' },
  );

  revealed.forEach((el) => observer.observe(el));

  // Reveals start at opacity 0, so an observer that never delivers leaves the
  // page blank. That happens in a document the browser is not rendering: a
  // tab opened in the background, a prerender, some embedded webviews. Show
  // everything if nothing has come through shortly after load: the animation
  // is worth losing, the content is not.
  const failsafe = () =>
    window.setTimeout(() => {
      if (delivered) return;
      // Jump straight to the end state. Going through the transition would
      // make visibility depend on the document being rendered, which is the
      // very thing that failed here.
      document.documentElement.classList.add('no-anim');
      revealed.forEach((el) => el.classList.add('is-in'));
      observer.disconnect();
    }, 1200);

  if (document.readyState === 'complete') failsafe();
  else window.addEventListener('load', failsafe, { once: true });

  // Siblings in a grid stagger against each other rather than against the page,
  // so a row reads as one gesture instead of a queue.
  document.querySelectorAll('[data-reveal-group]').forEach((group) => {
    Array.from(group.children).forEach((child, index) => {
      if (child.hasAttribute('data-reveal')) child.style.setProperty('--i', String(index));
    });
  });
}

/* ------------------------------------------------------------- demo form */

document.querySelectorAll('[data-demo-form]').forEach((form) => {
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const success = form.querySelector('.form-success');
    if (success) success.style.display = 'block';
    form.reset();
  });
});
