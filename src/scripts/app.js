/* Surrey Contracting Limited — interactions */

// ---------- Mobile nav ----------
const navToggle = document.getElementById('navToggle');
const navDrawer = document.getElementById('navDrawer');
navToggle.addEventListener('click', () => {
  const open = !navDrawer.hidden;
  navDrawer.hidden = open;
  navToggle.classList.toggle('open', !open);
});
navDrawer.querySelectorAll('a').forEach(a => {
  a.addEventListener('click', () => {
    navDrawer.hidden = true;
    navToggle.classList.remove('open');
  });
});

// Drawer collapsible groups (Services)
navDrawer.querySelectorAll('[data-drawer-toggle]').forEach(btn => {
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const sub = btn.nextElementSibling;
    const open = btn.getAttribute('aria-expanded') === 'true';
    btn.setAttribute('aria-expanded', !open);
    if (sub) sub.hidden = open;
  });
});

// ---------- Hero slider + word rotator ----------
const slides = document.querySelectorAll('.hero-slide');
const dotBtns = document.querySelectorAll('.dot-btn');
const wordTrack = document.getElementById('wordTrack');
const wordsCount = 3; // Demolition, Groundworks, Bulk Earthworks (a duplicate of the first word is appended for a seamless loop)

let activeSlide = 0;
let wordIdx = 0;
let slideTimer = null;
let wordTimer = null;

const setSlide = (i) => {
  activeSlide = i;
  slides.forEach((s, idx) => s.classList.toggle('is-active', idx === i));
  dotBtns.forEach((b, idx) => b.classList.toggle('is-active', idx === i));
  // swap hero background layers
  const heroBg = document.getElementById('heroBg');
  if (heroBg) heroBg.classList.toggle('show-2', i === 1);
  // when arriving on slide 2, kick off word rotator; when leaving, stop it
  if (i === 1) startWords(); else stopWords();
};

const startWords = () => {
  if (wordTimer) return;
  wordTimer = setInterval(rotateWord, 3000);
};
const stopWords = () => {
  if (wordTimer) { clearInterval(wordTimer); wordTimer = null; }
  if (!wordTrack) return; // homepage now ships a single hero slide with no rotator
  // reset to first word
  wordIdx = 0;
  wordTrack.style.transition = 'none';
  wordTrack.style.transform = 'translateY(0)';
  // force reflow then restore transition
  void wordTrack.offsetHeight;
  wordTrack.style.transition = '';
};
const rotateWord = () => {
  if (!wordTrack) return;
  wordIdx += 1;
  wordTrack.style.transform = `translateY(-${wordIdx}em)`;
  // when we hit the duplicate (index 3 == copy of index 0), snap back silently
  if (wordIdx === wordsCount) {
    setTimeout(() => {
      wordTrack.style.transition = 'none';
      wordIdx = 0;
      wordTrack.style.transform = 'translateY(0)';
      void wordTrack.offsetHeight;
      wordTrack.style.transition = '';
    }, 600);
  }
};

const advanceSlide = () => setSlide((activeSlide + 1) % slides.length);
const slideDurations = [5000, wordsCount * 3000]; // slide 1 = 5s, slide 2 = 3 words × 3s
const startSlideTimer = () => {
  if (slideTimer) clearTimeout(slideTimer);
  slideTimer = setTimeout(() => { advanceSlide(); startSlideTimer(); }, slideDurations[activeSlide] || 5000);
};

dotBtns.forEach((b) => {
  b.addEventListener('click', () => {
    setSlide(+b.dataset.go);
    startSlideTimer(); // reset timer on manual nav
  });
});

// Only run the slider when there is something to slide between.
if (slides.length > 1) {
  setSlide(0);
  startSlideTimer();
}

// ---------- Stats counters (progressive enhancement) ----------
// The final values are rendered in the static HTML so crawlers, AI systems and
// no-JS visitors always see the real numbers. When JS runs (and the visitor
// hasn't asked for reduced motion) we count up to the value already present.
const counters = document.querySelectorAll('.stat-num[data-target]');
const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const animateCount = el => {
  const target = +el.dataset.target;
  const suffix = el.dataset.suffix || '';
  const duration = 1400;
  const start = performance.now();
  const tick = (now) => {
    const t = Math.min(1, (now - start) / duration);
    const ease = 1 - Math.pow(1 - t, 3);
    el.textContent = Math.round(target * ease) + suffix;
    if (t < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
};
if (!prefersReducedMotion && counters.length) {
  const statObs = new IntersectionObserver((entries) => {
    entries.forEach(e => {
      if (e.isIntersecting) {
        animateCount(e.target);
        statObs.unobserve(e.target);
      }
    });
  }, { threshold: 0.4 });
  counters.forEach(c => statObs.observe(c));
}

// ---------- Testimonial slider ----------
const tTrack = document.getElementById('tTrack');
const tDots = document.querySelectorAll('#tDots button');
if (tTrack && tDots.length) {
  const total = tDots.length;
  let tIdx = 0;
  let tTimer;
  const goTo = (i) => {
    tIdx = (i + total) % total;
    tTrack.style.transform = `translateX(-${tIdx * 100}%)`;
    tDots.forEach((d, n) => d.classList.toggle('is-active', n === tIdx));
  };
  const start = () => { tTimer = setInterval(() => goTo(tIdx + 1), 6500); };
  const reset = () => { clearInterval(tTimer); start(); };
  tDots.forEach((d, n) => d.addEventListener('click', () => { goTo(n); reset(); }));
  const tSlider = document.getElementById('tSlider');
  if (tSlider) {
    tSlider.addEventListener('mouseenter', () => clearInterval(tTimer));
    tSlider.addEventListener('mouseleave', start);
  }
  start();
}

// ---------- Quote form ----------
const form = document.getElementById('quoteForm');
const success = document.getElementById('qfSuccess');
// Landing pages only (/lp/<slug>): a successful send goes on to
// /lp/<slug>/thanks. The homepage and /contact keep the in-page message.
const lpMatch = location.pathname.match(/^\/lp\/([a-z0-9-]+)$/);
if (form) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    // basic validation
    const required = form.querySelectorAll('[required]');
    let ok = true;
    required.forEach(f => {
      if (!f.value.trim()) {
        f.style.borderColor = '#ff6b6b';
        ok = false;
      } else {
        f.style.borderColor = '';
      }
    });
    if (!ok) return;

    const btn = form.querySelector('button[type=submit]');
    const originalLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Sending…';

    try {
      const body = new FormData(form);
      body.append('page', location.pathname + location.search);
      // Campaign label for YourTradeQuotes (the server relays it as sourceCampaign).
      if (form.dataset.leadSource) body.append('leadSource', form.dataset.leadSource);
      // Success only on a 2xx whose JSON body says ok: true. Network errors, the 15 second timeout, non-JSON
      // replies and server errors all land in the catch below, with the visitor's typed values kept.
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 15000);
      let res;
      try {
        res = await fetch('/api/contact', { method: 'POST', body, signal: ctl.signal });
      } finally {
        clearTimeout(timer);
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data || data.ok !== true) {
        // A 400 carries a message about the visitor's own input ("Please provide a valid email address.").
        const e = new Error('Send failed');
        if (res.status === 400 && data && typeof data.error === 'string') e.userMessage = data.error;
        throw e;
      }
      if (success) {
        success.hidden = false;
        success.style.color = '';
        success.removeAttribute('role');
        success.textContent = "Thanks — we've got it. A contracts manager will be in touch within one working day.";
      }
      // On a landing page, navigate once GTM has processed generate_lead
      // (GTM honours gtag's event_callback; the GA4 tag reads eventModel.*, so
      // this stays a gtag() call). The timer covers a blocked or slow GTM, so
      // the redirect always happens. The Ads conversion stays on this event.
      let redirected = false;
      const toThanks = () => {
        if (redirected || !lpMatch) return;
        redirected = true;
        location.assign(`/lp/${lpMatch[1]}/thanks${location.search}`);
      };
      const leadParams = {
        event_category: 'form',
        event_label: form.dataset.leadSource || 'quote_enquiry',
        form_id: form.id || 'quoteForm',
      };
      if (lpMatch) {
        leadParams.event_callback = toThanks;
        leadParams.event_timeout = 1200;
        setTimeout(toThanks, 1500);
      }
      if (typeof gtag === 'function') {
        gtag('event', 'generate_lead', leadParams);
      }
      btn.textContent = 'Sent ✓';
      form.reset();
    } catch (err) {
      btn.disabled = false;
      btn.textContent = originalLabel;
      if (success) {
        success.hidden = false;
        success.style.color = '#ff6b6b';
        success.setAttribute('role', 'alert');
        if (err && err.userMessage) {
          success.textContent = err.userMessage;
        } else {
          // Never the raw error text ("Failed to fetch"): always the phone number and email address.
          success.textContent = "Sorry, we couldn't send your enquiry. Please call us on ";
          const tel = document.createElement('a');
          tel.href = 'tel:01483323568';
          tel.textContent = '01483 323568';
          const mail = document.createElement('a');
          mail.href = 'mailto:info@surreycontracting.co.uk';
          mail.textContent = 'info@surreycontracting.co.uk';
          for (const a of [tel, mail]) { a.style.color = 'inherit'; a.style.textDecoration = 'underline'; }
          success.append(tel, ' or email ', mail, '.');
        }
      }
    }
  });
  // Back from /lp/<slug>/thanks can restore the landing page from the
  // back/forward cache with the button still disabled; make it usable again.
  if (lpMatch) {
    const btn = form.querySelector('button[type=submit]');
    const label = btn ? btn.textContent : '';
    window.addEventListener('pageshow', (e) => {
      if (!e.persisted || !btn) return;
      btn.disabled = false;
      btn.textContent = label;
      if (success) success.hidden = true;
    });
  }
}

// ---------- Phone & email click tracking ----------
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[href]');
  if (!a || typeof gtag !== 'function') return;
  const href = a.getAttribute('href') || '';
  if (href.startsWith('tel:')) {
    gtag('event', 'phone_click', { event_category: 'contact', event_label: href.replace('tel:', '') });
  } else if (href.startsWith('mailto:')) {
    gtag('event', 'email_click', { event_category: 'contact', event_label: href.replace('mailto:', '') });
  }
});

// ---------- Landing page sticky CTA ----------
const stickyCta = document.querySelector('.lp-sticky-cta');
if (stickyCta) {
  const formEl = document.getElementById('quoteForm');
  let formVisible = false;
  const update = () => {
    stickyCta.classList.toggle('is-visible', window.scrollY > 320 && !formVisible);
  };
  if (formEl) {
    new IntersectionObserver((entries) => {
      formVisible = entries[0].isIntersecting;
      update();
    }, { threshold: 0.15 }).observe(formEl);
  }
  window.addEventListener('scroll', update, { passive: true });
  update();
}

// ---------- Nav shadow is now baked in via CSS ----------

// ---------- Projects gallery filter ----------
const galleryGrid = document.getElementById('galleryGrid');
if (galleryGrid) {
  const cards = galleryGrid.querySelectorAll('.gallery-card');
  const state = { cat: 'All', svc: 'All' };
  const applyFilter = () => {
    cards.forEach(card => {
      // Support both data-cat (single) and data-cats (multiple, comma-separated)
      const cats = (card.dataset.cats || card.dataset.cat || '')
        .split(',').map(s => s.trim()).filter(Boolean);
      const s = card.dataset.svc;
      const catOk = state.cat === 'All' || cats.includes(state.cat);
      const svcOk = state.svc === 'All' || s === state.svc;
      card.classList.toggle('is-hidden', !(catOk && svcOk));
    });
  };
  document.querySelectorAll('.chip').forEach(btn => {
    btn.addEventListener('click', () => {
      const filter = btn.dataset.filter;
      const value = btn.dataset.value;
      // deactivate sibling chips in the same group
      btn.parentElement.querySelectorAll('.chip').forEach(c => c.classList.remove('is-active'));
      btn.classList.add('is-active');
      state[filter] = value;
      applyFilter();
    });
  });
}
