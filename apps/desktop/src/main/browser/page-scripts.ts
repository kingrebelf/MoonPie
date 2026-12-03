/**
 * Scripts the agent browser runs inside a page. They run in an isolated JavaScript world (the page's own scripts
 * cannot see or replace them) and share only the DOM with the page.
 *
 * Kept as plain JavaScript text: the bundler must not rename or wrap anything inside them.
 */

/** How the agent points at an element: a reference number from `read`/`elements`, a CSS selector, or visible text. */
export interface ElementTarget {
  ref?: number;
  selector?: string;
  text?: string;
}

export interface PageElement {
  ref: number;
  /** `link`, `button`, `input:text`, `select`, `textarea`, `checkbox`, ... */
  kind: string;
  label: string;
  href?: string;
}

export interface ReadResult {
  url: string;
  title: string;
  text: string;
  elements: PageElement[];
  /** More interactive elements exist than were numbered. */
  moreElements: boolean;
}

export interface TargetInfo {
  found: boolean;
  /** Why the target could not be used (not found, ambiguous selector, ...). */
  error?: string;
  kind?: string;
  label?: string;
  /** Activating this element would submit a form. */
  submits?: boolean;
  /** Where the form would be sent. */
  formAction?: string;
  /** Centre of the element in viewport pixels, after scrolling it into view. */
  x?: number;
  y?: number;
  /** The centre point really hits this element (nothing covers it). */
  hittable?: boolean;
  /** A text field, select or contenteditable that can take text. */
  editable?: boolean;
}

/**
 * The library. Defines `window.__mp` in the isolated world once per document; every call re-sends it, which is cheap
 * and covers navigations since the last call.
 */
export const PAGE_LIBRARY = String.raw`
(function () {
  if (window.__mp && window.__mp.v === 3) return;
  var REF = 'data-mp-ref';
  var INTERACTIVE = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=tab],[role=menuitem],[contenteditable=""],[contenteditable=true]';
  function norm(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }
  function visible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    var r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    var st = getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) !== 0;
  }
  function kindOf(el) {
    var tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'input') {
      var t = (el.getAttribute('type') || 'text').toLowerCase();
      if (t === 'submit' || t === 'button' || t === 'reset' || t === 'image') return 'button';
      if (t === 'checkbox' || t === 'radio') return t;
      return 'input:' + t;
    }
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'select' || tag === 'textarea') return tag;
    var role = el.getAttribute('role');
    if (role) return role;
    if (el.isContentEditable) return 'editable';
    return tag;
  }
  function labelOf(el) {
    var aria = el.getAttribute('aria-label');
    if (aria) return norm(aria);
    var by = el.getAttribute('aria-labelledby');
    if (by) {
      var parts = by.split(/\s+/).map(function (id) { var n = document.getElementById(id); return n ? n.innerText : ''; });
      var t = norm(parts.join(' '));
      if (t) return t;
    }
    if (el.labels && el.labels.length) { var l = norm(el.labels[0].innerText); if (l) return l; }
    var tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea') {
      var t2 = (el.getAttribute('type') || '').toLowerCase();
      if (t2 === 'submit' || t2 === 'button') return norm(el.value) || 'Submit';
      return norm(el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '');
    }
    if (tag === 'select') { var o = el.options[el.selectedIndex]; return norm(el.getAttribute('name') || '') + (o ? ' = ' + norm(o.text) : ''); }
    var txt = norm(el.innerText);
    if (!txt) { var img = el.querySelector('img[alt]'); if (img) txt = norm(img.getAttribute('alt')); }
    return txt || norm(el.getAttribute('title') || '');
  }
  function editable(el) {
    var tag = el.tagName.toLowerCase();
    if (tag === 'textarea' || tag === 'select' || el.isContentEditable) return true;
    if (tag !== 'input') return false;
    var t = (el.getAttribute('type') || 'text').toLowerCase();
    return ['submit', 'button', 'reset', 'image', 'checkbox', 'radio', 'file', 'hidden', 'range', 'color'].indexOf(t) < 0;
  }
  function submits(el) {
    var tag = el.tagName.toLowerCase();
    var form = el.form || (el.closest && el.closest('form'));
    if (!form) return null;
    if (tag === 'button') { var bt = (el.getAttribute('type') || 'submit').toLowerCase(); return bt === 'submit' ? form : null; }
    if (tag === 'input') { var it = (el.getAttribute('type') || 'text').toLowerCase(); return it === 'submit' || it === 'image' ? form : null; }
    return null;
  }
  function number(max) {
    var old = document.querySelectorAll('[' + REF + ']');
    for (var i = 0; i < old.length; i++) old[i].removeAttribute(REF);
    var out = [], all = document.querySelectorAll(INTERACTIVE), n = 0, more = false;
    for (var j = 0; j < all.length; j++) {
      var el = all[j];
      if (!visible(el) || el.disabled) continue;
      if (n >= max) { more = true; break; }
      n++;
      el.setAttribute(REF, String(n));
      var item = { ref: n, kind: kindOf(el), label: labelOf(el).slice(0, 120) };
      if (el.tagName.toLowerCase() === 'a') item.href = el.href;
      out.push(item);
    }
    return { elements: out, more: more };
  }
  function find(t) {
    if (t.ref != null) {
      var r = document.querySelector('[' + REF + '="' + Number(t.ref) + '"]');
      return r ? { el: r } : { error: 'No element numbered ' + t.ref + ' on this page. Read the page again to get fresh numbers.' };
    }
    if (t.selector) {
      var list;
      try { list = document.querySelectorAll(t.selector); } catch (e) { return { error: 'Invalid CSS selector: ' + t.selector }; }
      var shown = Array.prototype.filter.call(list, visible);
      var pick = shown[0] || list[0];
      return pick ? { el: pick } : { error: 'Nothing matches the selector ' + t.selector + '.' };
    }
    if (t.text) {
      var want = norm(t.text).toLowerCase();
      var cands = Array.prototype.filter.call(document.querySelectorAll(INTERACTIVE + ',label'), visible);
      var exact = null, partial = null;
      for (var k = 0; k < cands.length; k++) {
        var lab = labelOf(cands[k]).toLowerCase();
        if (!lab) continue;
        if (lab === want) { exact = cands[k]; break; }
        if (!partial && lab.indexOf(want) >= 0) partial = cands[k];
      }
      var hit = exact || partial;
      if (hit && hit.tagName.toLowerCase() === 'label' && hit.control) hit = hit.control;
      return hit ? { el: hit } : { error: 'No link, button or field with the text "' + t.text + '".' };
    }
    var a = document.activeElement;
    return a && a !== document.body ? { el: a } : { error: 'Say which element: ref, selector or text.' };
  }
  function readable(root) {
    var main = root || document.querySelector('main, article, [role=main]');
    if (!main || norm(main.innerText).length < 200) main = root || document.body;
    if (!main) return '';
    var text = main.innerText || '';
    return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  window.__mp = {
    v: 3,
    guard: { allow: false, blocked: null },
    read: function (a) {
      var root = null;
      if (a.selector) { try { root = document.querySelector(a.selector); } catch (e) { root = null; } if (!root) return { error: 'Nothing matches the selector ' + a.selector + '.' }; }
      var nums = number(a.maxElements || 150);
      return { url: location.href, title: document.title, text: readable(root), elements: nums.elements, moreElements: nums.more };
    },
    links: function (a) {
      var out = [], seen = {}, all = document.querySelectorAll('a[href]');
      for (var i = 0; i < all.length && out.length < (a.max || 300); i++) {
        var h = all[i].href;
        if (!h || seen[h] || h.indexOf('javascript:') === 0) continue;
        seen[h] = 1;
        out.push({ text: labelOf(all[i]).slice(0, 120), href: h });
      }
      return out;
    },
    describe: function (t) {
      var f = find(t);
      if (!f.el) return { found: false, error: f.error };
      var el = f.el;
      var form = submits(el);
      if (t.enter && !form && el.tagName.toLowerCase() === 'input' && editable(el)) form = el.form;
      if (el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center' });
      var r = el.getBoundingClientRect();
      var x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
      var at = document.elementFromPoint(x, y);
      return {
        found: true, kind: kindOf(el), label: labelOf(el).slice(0, 120), submits: !!form,
        formAction: form ? (form.action || location.href) : undefined,
        x: x, y: y, hittable: !!at && (at === el || el.contains(at)), editable: editable(el),
      };
    },
    arm: function (allow) {
      var g = window.__mp.guard;
      g.allow = !!allow; g.blocked = null;
      if (!window.__mpGuardOn) {
        window.__mpGuardOn = true;
        document.addEventListener('submit', function (e) {
          if (window.__mp.guard.allow) return;
          e.preventDefault(); e.stopImmediatePropagation();
          var f = e.target;
          window.__mp.guard.blocked = (f && f.action) || location.href;
        }, true);
      }
      return true;
    },
    disarm: function () { var g = window.__mp.guard, b = g.blocked; g.allow = false; g.blocked = null; return b; },
    click: function (t) { var f = find(t); if (!f.el) return f.error; f.el.click(); return null; },
    focus: function (t) { var f = find(t); if (!f.el) return f.error; f.el.focus(); return null; },
    fill: function (t) {
      var f = find(t); if (!f.el) return f.error;
      var el = f.el, tag = el.tagName.toLowerCase();
      if (!editable(el)) return 'That element does not take text (' + kindOf(el) + ').';
      el.focus();
      if (el.isContentEditable) { el.textContent = t.value; el.dispatchEvent(new InputEvent('input', { bubbles: true })); return null; }
      if (tag === 'select') {
        var want = norm(t.value).toLowerCase(), opt = null;
        for (var i = 0; i < el.options.length; i++) { var o = el.options[i]; if (norm(o.text).toLowerCase() === want || String(o.value).toLowerCase() === want) { opt = o; break; } }
        if (!opt) return 'The list has no option "' + t.value + '".';
        el.value = opt.value;
      } else {
        var proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        var setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        setter.call(el, t.value);
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return null;
    },
    scroll: function (a) {
      if (a.target) { var f = find(a.target); if (!f.el) return f.error; f.el.scrollIntoView({ block: 'center' }); return null; }
      var h = window.innerHeight * 0.8 * (a.amount || 1);
      var dx = a.direction === 'left' ? -h : a.direction === 'right' ? h : 0;
      var dy = a.direction === 'up' ? -h : a.direction === 'down' || !a.direction ? h : 0;
      if (a.direction === 'top') { window.scrollTo(0, 0); return null; }
      if (a.direction === 'bottom') { window.scrollTo(0, document.documentElement.scrollHeight); return null; }
      window.scrollBy(dx, dy);
      return null;
    },
    position: function () {
      var d = document.documentElement;
      return { y: Math.round(window.scrollY), height: Math.round(d.scrollHeight), view: Math.round(window.innerHeight) };
    },
    exists: function (t) { return !!find(t).el; },
    hasText: function (s) { return (document.body ? document.body.innerText : '').toLowerCase().indexOf(String(s).toLowerCase()) >= 0; },
  };
})();
`;

/** A call into the library: the library text followed by one function call with JSON arguments. */
export function pageCall(fn: keyof PageFunctions, ...args: unknown[]): string {
  return `${PAGE_LIBRARY}\nwindow.__mp.${fn}(${args.map((a) => JSON.stringify(a ?? null)).join(', ')});`;
}

/** The library functions and what they return, for typing the calls in the controller. */
export interface PageFunctions {
  read: ReadResult | { error: string };
  links: { text: string; href: string }[];
  describe: TargetInfo;
  arm: boolean;
  disarm: string | null;
  click: string | null;
  focus: string | null;
  fill: string | null;
  scroll: string | null;
  position: { y: number; height: number; view: number };
  exists: boolean;
  hasText: boolean;
}
