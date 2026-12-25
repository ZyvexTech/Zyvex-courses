// empty review boxes show only in the preview on this computer, never on the live website
if (['localhost', '127.0.0.1'].includes(location.hostname)) document.querySelectorAll('[data-soon]').forEach(s => s.classList.add('preview'));

// buttons: every button jumps to the buy section until CHECKOUT_URL is set in index.html
document.querySelectorAll('[data-buy]').forEach(a => {
  if (CHECKOUT_URL) { a.href = CHECKOUT_URL; return; }
  if ('final' in a.dataset) a.addEventListener('click', e => { e.preventDefault(); document.querySelector('.msg').hidden = false; });
});

// video cover images load only when the visitor scrolls near them
const whenNear = (els, run, options) => {
  const o = new IntersectionObserver(es => es.forEach(e => {
    if (e.isIntersecting) { o.unobserve(e.target); run(e.target); }
  }), options);
  els.forEach(el => o.observe(el));
};
const showCover = v => { v.poster = v.dataset.poster; };
const coverMargin = {rootMargin: '600px 0px'};
whenNear(document.querySelectorAll('.rail'), r => whenNear(r.querySelectorAll('[data-poster]'), showCover, {root: r, rootMargin: '0px 300px'}), coverMargin);
whenNear([...document.querySelectorAll('[data-poster]')].filter(v => !v.closest('.rail')), showCover, coverMargin);

// videos play only while they are on screen
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
const io = new IntersectionObserver(es => es.forEach(({target: v, isIntersecting}) => {
  if (isIntersecting && !calm) v.play().catch(() => {}); else v.pause();
}), {threshold: .35});
document.querySelectorAll('video.auto').forEach(v => io.observe(v));

// sound button on the demo clips: one at a time
document.querySelectorAll('.snd').forEach(b => b.addEventListener('click', () => {
  const v = b.closest('article').querySelector('video'), on = v.muted;
  document.querySelectorAll('.snd.on').forEach(x => { x.classList.remove('on'); x.closest('article').querySelector('video').muted = true; });
  v.muted = !on; b.classList.toggle('on', on);
  if (on) { v.currentTime = 0; v.play(); }
}));

// reels open full size with sound
const lb = document.querySelector('.lb'), lv = lb.querySelector('video');
document.querySelectorAll('[data-play]').forEach(r => r.addEventListener('click', () => {
  document.querySelectorAll('.snd.on').forEach(x => x.click());
  lv.src = `media/${r.dataset.play}.mp4`; lv.poster = `media/${r.dataset.play}.jpg`; lb.showModal(); lv.play().catch(() => {});
}));
lb.addEventListener('close', () => { lv.pause(); lv.removeAttribute('src'); lv.load(); });
lb.addEventListener('click', e => { if (e.target === lb) lb.close(); });
lb.querySelector('.lb-x').addEventListener('click', () => lb.close());

// carousel arrows: go back to the start at the end
document.querySelectorAll('.next').forEach(b => b.addEventListener('click', () => {
  const r = b.previousElementSibling, end = r.scrollLeft + r.clientWidth >= r.scrollWidth - 10;
  r.scrollTo({left: end ? 0 : r.scrollLeft + r.firstElementChild.offsetWidth + 20, behavior: calm ? 'auto' : 'smooth'});
}));

// reviews slider: Swiper loads only when the visitor gets near it. If it fails, the reviews stay a plain swipe row
const loadFile = (tag, props) => new Promise((ok, fail) => {
  document.head.append(Object.assign(document.createElement(tag), props, {onload: ok, onerror: fail}));
});
whenNear(document.querySelectorAll('.revs'), el => Promise.all([
  loadFile('link', {rel: 'stylesheet', href: 'vendor/swiper/swiper-bundle.min.css'}),
  loadFile('script', {src: 'vendor/swiper/swiper-bundle.min.js'})
]).then(() => {
  const s = new Swiper(el, {
    loop: true, speed: calm ? 0 : 600, spaceBetween: 20, slidesPerView: 1, longSwipesRatio: .2, touchEventsTarget: 'container',
    breakpoints: {810: {slidesPerView: 2}, 1001: {slidesPerView: 3}},
    navigation: {prevEl: '.rv-prev', nextEl: '.rv-next', addIcons: false},
    pagination: {el: '.rv-dots', clickable: true},
    // moves by itself, waits while the mouse is on it, stops once the visitor takes over. Phones show one review, so they get longer to read
    autoplay: calm ? false : {delay: innerWidth < 810 ? 10000 : 6000, pauseOnMouseEnter: true, disableOnInteraction: true}
  });
  document.querySelector('.revs-nav').addEventListener('click', () => s.autoplay.stop());
}).catch(() => {}), {rootMargin: '800px 0px'});
