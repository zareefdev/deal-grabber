#!/usr/bin/env node
/**
 * Generates the crawlable landing pages from the scraped snapshot.
 *
 * The live homepage renders its grid with JavaScript, which means a crawler sees an
 * empty page. These pages close that gap: one static, fully-linked page per category,
 * store and price band, each with real cards in the HTML and an ItemList in the JSON-LD.
 *
 * Pages are cut from the same publishable pool the live feed uses (fresh, in-stock,
 * >= MIN_DEAL_PRICE, capped at MAX_DEALS, mixed 70/30), so a count on a landing page
 * always matches what the feed shows for the same slice.
 *
 * Usage: node scripts/build-pages.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AMAZON_SHARE, BRANDS, CATEGORIES, MAX_DEALS, MIN_DEAL_PRICE, MIN_PAGE_DEALS, PRICE_BANDS, STORES,
  SUBCATEGORIES, affiliateUrl, dealPrice, dedupeVariants, escapeHtml, feedFromSnapshot, formatRupees,
  pickSpotlight, publishable, spotlightConfig
} from './lib/publish.mjs';
import {
  BASE_CSS, REFRESH_MINUTES, SITE_NAME, SITE_URL, TOKENS,
  renderDealCard, renderDisclosure, renderFooter, renderHead, renderNav, renderStats, setLiveSlugs
} from './lib/render.mjs';
import { HOMEPAGE_RUNTIME } from './lib/runtime.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const SNAPSHOT = path.join(PUBLIC_DIR, 'deals.json');

/** Cards baked into a landing page. Beyond this the HTML stops being worth the bytes. */
const MAX_CARDS_PER_PAGE = 60;

/**
 * A brand page is a thin slice by nature — Samsung has far fewer live rows than the whole
 * Electronics bucket — so it earns a page earlier than a category does. Below this a brand
 * page repeats the category page with a different heading and adds nothing for a searcher.
 */
const MIN_BRAND_DEALS = 10;

/**
 * Category × price slices. These are the queries people actually type ("mobile under
 * 15000", "laptop above 50000"), and a category page alone cannot rank for them because
 * its heading carries no price.
 */
const CATEGORY_PRICE_SLICES = [
  { slug: 'under-5000', label: 'under ₹5,000', test: price => price < 5000 },
  { slug: 'under-10000', label: 'under ₹10,000', test: price => price < 10000 },
  { slug: 'under-25000', label: 'under ₹25,000', test: price => price < 25000 },
  { slug: 'under-50000', label: 'under ₹50,000', test: price => price < 50000 },
  { slug: 'over-50000', label: 'above ₹50,000', test: price => price > 50000 }
];

/** The plural noun each category's headings use ("mobile phones under ₹15,000"). */
const CATEGORY_NOUN = { Mobiles: 'mobile phones', Laptops: 'laptops', Electronics: 'electronics' };

/** Homepage-only CSS: the live controls, flagship spotlight and the opt-in card. */
const HOME_CSS = `
.controls{display:flex;align-items:center;justify-content:space-between;gap:14px;margin:0 0 12px}
.controls h2{margin:0;font-family:var(--font-display);font-size:clamp(19px,2.6vw,25px);font-weight:700;letter-spacing:-.04em}
.toolbar{display:grid;gap:11px;margin:0 0 24px;padding:16px 18px;border:1px solid var(--line);border-radius:var(--radius);background:var(--surface)}
.search{min-height:46px;padding:0 14px;border:1px solid var(--line);border-radius:11px;background:var(--paper);font-size:14px}
.search:focus{border-color:var(--lime-deep)}
.toolbar-actions{display:flex;flex-wrap:wrap;gap:8px}
.refresh,.pause{min-height:44px;padding:0 15px;border:1px solid var(--ink);border-radius:11px;background:var(--ink);color:#fff;font-size:13px;font-weight:700;cursor:pointer}
.pause{border-color:var(--line);background:var(--surface);color:var(--muted)}
.refresh:disabled{opacity:.55;cursor:default}
.refresh-meta{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px 16px;color:var(--muted-2);font-size:11.5px}
.status{display:inline-flex;align-items:center;gap:7px}
.dot{width:7px;height:7px;border-radius:50%;background:var(--muted-2)}
.dot.live{background:#3f9c2f}
.dot.partial{background:#c08a1e}
.dot.error{background:#c2453a}
.filters{display:flex;flex-wrap:wrap;gap:7px;margin:0 0 14px}

/* Marquee split: the copy sits left, the single hottest flagship right, and the
   remaining picks line up below as one compact rail. The spotlight brings no box
   of its own — everything sits on the hero's dark stage. */
.hero-top{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,486px);gap:clamp(22px,3vw,40px);align-items:center}
.hero-copy,.hero-lead-slot{min-width:0}
.hero-lead-slot:empty{display:none}
.spotlight{margin:clamp(20px,3vw,30px) 0 0}
.spotlight[hidden]{display:none}
.spotlight-head{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:4px 18px}
.spotlight-title{margin:0;font-family:var(--font-display);font-size:clamp(17px,2.2vw,20px);font-weight:700;letter-spacing:-.04em;color:#eef3e9}
.spotlight-note{margin:0;color:#8ea096;font-size:11.5px;line-height:1.5}
.spotlight-grid{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px;margin-top:13px}
.hero-card{display:flex;flex-direction:column;gap:9px;padding:4px;border:1px solid #2a3830;border-radius:16px;background:linear-gradient(165deg,#1d2b24,#15211b);color:inherit;text-decoration:none;transition:transform .18s ease,border-color .18s ease,box-shadow .18s ease}
.hero-card:hover{transform:translateY(-3px);border-color:rgba(200,242,108,.5);box-shadow:0 20px 36px -26px rgba(0,0,0,.65)}
.hero-media{position:relative;display:block;aspect-ratio:1/1;border-radius:12px;background:#fff;overflow:hidden}
.hero-media img{display:block;width:100%;height:100%;object-fit:contain;mix-blend-mode:multiply}
.hero-media .image-fallback,.image-fallback{display:grid;place-items:center;height:100%;color:#a5aaa2;font-size:12px}
.hero-info{display:flex;flex:1;flex-direction:column;gap:8px;min-width:0}
.hero-chips{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.hero-flame{padding:3px 9px;border-radius:99px;background:var(--lime);color:var(--lime-ink);font-size:9.5px;font-weight:800;letter-spacing:.05em;text-transform:uppercase;white-space:nowrap}
.hero-tag{align-self:flex-start;padding:3px 9px;border:1px solid rgba(200,242,108,.3);border-radius:99px;background:rgba(200,242,108,.1);color:var(--lime);font-size:9.5px;font-weight:800;letter-spacing:.05em;text-transform:uppercase}
.hero-chips .hero-tag{align-self:auto}
.hero-info h3{display:-webkit-box;overflow:hidden;-webkit-box-orient:vertical;-webkit-line-clamp:2;min-height:2.6em;margin:0;color:#e4ebe4;font-size:12.5px;line-height:1.35;font-weight:600}
.hero-price{display:flex;align-items:baseline;flex-wrap:wrap;gap:6px;margin-top:auto}
.hero-now{font-family:var(--font-display);font-size:19px;font-weight:700;letter-spacing:-.035em;color:#fff}
.hero-was{color:#87958b;font-size:11px;text-decoration:line-through}
.hero-off{padding:3px 8px;border-radius:7px;background:var(--lime);color:var(--lime-ink);font-size:10.5px;font-weight:800;white-space:nowrap}
.hero-cta{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:9px;border-top:1px solid #2b3931;color:#9db0a2;font-size:11px;font-weight:700}
.hero-cta span:last-child{color:var(--lime)}
/* The featured flagship: image plate left, roomier type and a solid CTA right. */
.hero-lead{display:grid;grid-template-columns:minmax(0,236px) minmax(0,1fr);gap:16px;align-items:center;padding:12px;border-radius:20px}
.hero-lead .hero-info{gap:10px}
.hero-lead h3{-webkit-line-clamp:3;min-height:0;font-size:15px;line-height:1.4}
.hero-lead .hero-now{font-size:27px}
.hero-lead .hero-was{font-size:12px}
.hero-lead .hero-off{font-size:11.5px;padding:4px 10px}
.hero-lead .hero-cta{border-top:0;padding-top:4px}
.hero-lead .hero-cta span:last-child{margin-inline-start:auto;background:var(--lime);color:var(--lime-ink);padding:9px 14px;border-radius:11px;font-size:12px}

.alerts{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:14px 22px;margin:0 0 26px;padding:17px 19px;border:1px solid var(--line);border-radius:var(--radius);background:var(--surface)}
.alerts[hidden]{display:none}
.alerts-text{max-width:560px}
.alerts-text h2{margin:6px 0;font-family:var(--font-display);font-size:clamp(17px,2.3vw,21px);font-weight:700;letter-spacing:-.035em}
.alerts-text p{margin:0;color:var(--muted);font-size:12px;line-height:1.55}
.alerts-actions{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.alerts-btn{min-height:44px;padding:0 16px;border:1px solid var(--lime-deep);border-radius:11px;background:var(--lime);color:var(--lime-ink);font-size:13px;font-weight:700;cursor:pointer}
.alerts-btn.ghost{border-color:var(--line);background:var(--surface);color:var(--muted)}
.alerts-btn:disabled{opacity:.55;cursor:default}
.alerts-state{flex-basis:100%;color:var(--muted);font-size:11px}

.hero h1 span{color:var(--lime)}
@media (max-width:1080px){.spotlight-grid{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media (max-width:980px){
  .hero-top{grid-template-columns:minmax(0,1fr);gap:20px}
  .hero-lead{grid-template-columns:minmax(0,280px) minmax(0,1fr)}
}
@media (max-width:760px){.spotlight-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:600px){
  .spotlight{margin:16px 0 0}
  .hero-top{gap:15px}
  /* minmax(0,1fr), not 1fr: a bare 1fr track is floored at its min-content, so one
     flagship whose title holds a long unbreakable token widened the single column —
     and every card in it — past the phone's width, scrolling the page sideways.
     The row's info column needs min-width:0 for the same reason. */
  .spotlight-grid{grid-template-columns:minmax(0,1fr);gap:9px;margin-top:12px}
  /* Row layout: image left, price and CTA on one line, so the flagships stack into
     a phone screen without the title wrapping into a paragraph. */
  .hero-card{flex-direction:row;align-items:center;gap:8px;padding:6px;min-width:0;overflow:hidden}
  .hero-media{flex:0 0 192px;width:192px;aspect-ratio:1}
  .hero-info{gap:4px;min-width:0}
  .hero-info h3{-webkit-line-clamp:2;min-height:0;font-size:12px;overflow-wrap:anywhere}
  .hero-tag{font-size:9px;padding:2px 8px}
  .hero-flame{font-size:9px;padding:2px 8px}
  .hero-now{font-size:16px}
  .hero-was{font-size:10.5px}
  .hero-off{font-size:10px}
  .hero-cta{padding-top:6px;font-size:10.5px}
  /* The featured card keeps its grid, just narrower: the rail's flex-row rules
     above don't reach it, and a fixed 192px plate would burst the 150px track. */
  .hero-lead{grid-template-columns:minmax(0,150px) minmax(0,1fr);gap:10px;padding:8px}
  .hero-lead .hero-media{width:auto;flex:none}
  .hero-lead h3{-webkit-line-clamp:2;font-size:12px}
  .hero-lead .hero-now{font-size:18px}
  .hero-lead .hero-cta{padding-top:2px}
  .hero-lead .hero-cta span:last-child{padding:7px 11px;font-size:11px}
  .alerts{padding:14px}
  .alerts-btn{flex:1 1 auto}
}
/* Smallest phones: 192px leaves the info column ~110px, so the brand tag and the
   CTA wrapped onto two lines. One notch off the image buys a full line back. */
@media (max-width:380px){
  .hero-media{flex:0 0 168px;width:168px}
  .hero-lead{grid-template-columns:minmax(0,132px) minmax(0,1fr)}
  .hero-tag{white-space:nowrap}
  .hero-cta{white-space:nowrap;gap:6px}
  .hero-cta span:last-child{font-size:10px}
  .hero-lead .hero-cta{white-space:normal}
}
`.trim();

/** Every slug this generator owns. Deleting exactly this set keeps stale pages out. */
const OWNED_SLUGS = [
  ...CATEGORIES.map(c => c.slug),
  ...STORES.map(s => s.slug),
  ...PRICE_BANDS.map(p => p.slug),
  ...BRANDS.map(b => b.slug),
  ...SUBCATEGORIES.map(s => s.slug),
  'about',
  // Every potential category × price slice, not just the ones that qualify this run, so a
  // slice that thins out cannot leave yesterday's indexable page behind.
  ...CATEGORIES.flatMap(c => CATEGORY_PRICE_SLICES.map(slice => `${c.slug}/${slice.slug}`))
];

// FAQ entries are plain {name, answer} records. Both consumers — the visible <dl> and
// the FAQPage schema — read that shape, so a question can never end up with an empty
// answer in one place and a filled one in the other. (They used to be pre-shaped
// schema nodes, which the {name, answer} readers silently turned into blank <dd>s and
// blank acceptedAnswer.text.)
const AFFILIATE_FAQ = {
  name: 'Is this site affiliated with Amazon or Flipkart?',
  answer: 'No. It is an independent tracker that only reads publicly visible listings and links back to the stores. It takes part in the Amazon Associates programme, so some links are affiliate links and we may earn a commission from qualifying purchases, at no extra cost to you. It never changes the price you pay.'
};

const FRESHNESS_FAQ = {
  name: 'How often are these deals updated?',
  answer: `A scheduled job re-reads Amazon.in and Flipkart and republishes the feed roughly every ${REFRESH_MINUTES} minutes. Anything that leaves the stores ages out, so expired listings drop off on their own.`
};

const PRICE_FAQ = {
  name: 'Are the prices guaranteed?',
  answer: 'No. Prices, stock and offers change without notice, so always confirm the final amount at checkout on Amazon.in or Flipkart.'
};

/** FAQPage node built from the {name, answer} records, so schema and page always agree. */
function faqSchemaNode(faq, path) {
  return {
    '@type': 'FAQPage',
    '@id': `${SITE_URL}${path}#faq`,
    mainEntity: faq.map(item => ({
      '@type': 'Question',
      name: item.name,
      acceptedAnswer: { '@type': 'Answer', text: item.answer }
    }))
  };
}

/** The visible <dl>. Google only credits FAQPage markup whose answers are on the page. */
function faqHtmlBlock(faq, heading = 'Frequently asked questions') {
  if (!faq || !faq.length) return '';
  return `<h3>${escapeHtml(heading)}</h3>
<dl>${faq.map(item => `<dt>${escapeHtml(item.name)}</dt><dd>${escapeHtml(item.answer)}</dd>`).join('')}</dl>`;
}

// The homepage names the site in its affiliate answer and promises the same
// behaviour as the landing pages, so both the visible <dl> and the FAQPage schema
// are generated from this one list.
const homeFaq = () => [
  {
    name: `Is ${SITE_NAME} affiliated with Amazon or Flipkart?`,
    answer: 'No. It is an independent tracker that only reads publicly visible listings and links back to the stores. It takes part in the Amazon Associates programme, so some links are affiliate links and we may earn a commission from qualifying purchases — at no extra cost to you, and it never changes the price you pay.'
  },
  PRICE_FAQ,
  {
    name: 'How often is the deal feed updated?',
    answer: 'Throughout the day on a scheduled refresh. Each rebuild drops out-of-stock and expired listings and re-reads both stores, so the page never shows a dead deal.'
  }
];

function loadSnapshot() {
  if (!fs.existsSync(SNAPSHOT)) {
    console.warn('[pages] no deals.json yet — skipping build');
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8'));
  } catch (error) {
    console.warn(`[pages] deals.json is unreadable (${error.message}) — skipping build`);
    return null;
  }
}

/** Cheapest / median / most expensive, used for the price-band pages and the stats strip. */
function priceStats(deals) {
  if (!deals.length) return { min: 0, max: 0, median: 0, avgOff: 0 };
  const prices = deals.map(dealPrice).sort((a, b) => a - b);
  const mid = Math.floor(prices.length / 2);
  const median = prices.length % 2 ? prices[mid] : Math.round((prices[mid - 1] + prices[mid]) / 2);
  const avgOff = deals.reduce((sum, d) => sum + (Number(d.discount) || 0), 0) / deals.length;
  return { min: prices[0], max: prices[prices.length - 1], median, avgOff: Math.round(avgOff) };
}

/** Links out to the other landing pages, so the generated set is fully interlinked. */
function siblingLinks(currentSlug, pool) {
  const pages = [
    ...CATEGORIES.map(c => ({ href: `/${c.slug}/`, label: c.h1, test: d => d.category === c.key })),
    ...STORES.map(s => ({ href: `/${s.slug}/`, label: s.h1, test: d => d.store === s.key })),
    ...PRICE_BANDS.map(b => ({ href: `/${b.slug}/`, label: b.h1, test: d => b.test(dealPrice(d)) })),
    ...SUBCATEGORIES.map(s => ({ href: `/${s.slug}/`, label: s.h1, test: d => s.test.test(d.title) })),
    ...BRANDS.map(b => ({ href: `/${b.slug}/`, label: `${b.key} deals`, test: d => b.test.test(d.title) }))
  ];
  return pages
    .filter(page => page.href !== `/${currentSlug}/`)
    .map(page => {
      const count = pool.filter(page.test).length;
      return { ...page, count };
    })
    .filter(page => page.count >= MIN_PAGE_DEALS)
    .sort((a, b) => b.count - a.count);
}

function breadcrumbSchema(trail) {
  return {
    '@type': 'BreadcrumbList',
    itemListElement: trail.map((crumb, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: crumb.label,
      item: `${SITE_URL}${crumb.href}`
    }))
  };
}

function itemListSchema(name, description, deals, path) {
  return {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    '@id': `${SITE_URL}${path}#deals`,
    name,
    description,
    numberOfItems: deals.length,
    itemListOrder: 'https://schema.org/ItemListOrderDescending',
    itemListElement: deals.map((deal, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      item: {
        '@type': 'Product',
        name: deal.title,
        url: deal.url,
        ...(deal.image ? { image: deal.image } : {}),
        offers: {
          '@type': 'Offer',
          price: String(dealPrice(deal)),
          priceCurrency: 'INR',
          availability: 'https://schema.org/InStock',
          url: deal.url
        }
      }
    }))
  };
}

/**
 * Renders one landing page. `spec` describes the slice; `deals` is already filtered
 * to publishable rows from the mixed feed.
 */
function renderPage(spec, deals, snapshotDate) {
  const { slug, title, h1, description, lede, crumbs, breadcrumbTrail, stats, extraProse, faq } = spec;
  const path = `/${slug}/`;

  // Collapse colour/storage variants: a raw sort by discount stacks eight cards of
  // the same phone, which reads as spam to both a visitor and a crawler.
  const distinct = dedupeVariants(deals);
  const ranked = distinct.slice().sort((a, b) => (b.discount || 0) - (a.discount || 0));
  const shown = ranked.slice(0, MAX_CARDS_PER_PAGE);
  const truncated = ranked.length > shown.length;

  const statsHtml = renderStats(stats);
  const cards = shown.length
    ? shown.map(renderDealCard).join('\n')
    : `<div class="state"><h3>No matching deals right now</h3><p>This slice is empty in the current snapshot. The full feed refreshes every ${REFRESH_MINUTES} minutes — check the <a href="/">all deals page</a> for what is live today.</p></div>`;

  // Counts must describe what is actually on the page, so a heading never claims more
  // listings than the cards below it.
  const summary = truncated
    ? `Showing the ${shown.length} deepest discounts of <strong>${ranked.length}</strong> distinct ${ranked.length === 1 ? 'product' : 'products'} in this category.`
    : `<strong>${ranked.length}</strong> distinct ${ranked.length === 1 ? 'product' : 'products'} in this category, all in stock right now.`;

  const links = siblingLinks(slug, deals).slice(0, 14);
  const linkChips = links.map(link =>
    `<a class="chip" href="${link.href}">${escapeHtml(link.label)} <span class="chip-n">${link.count}</span></a>`
  ).join('\n');

  // The trail must end at the current page exactly once. It used to append the h1
  // on top of a trail whose last entry was already that same page, so every landing
  // page read "Home / Mobile Phone Deals / Mobile phone deals".
  const trail = breadcrumbTrail || [];
  const lastLabel = (trail.length ? trail[trail.length - 1].label : '').trim();
  const endsHere = lastLabel.toLowerCase() === h1.trim().toLowerCase();
  const breadcrumbHtml = `<nav class="crumbs" aria-label="Breadcrumb"><ol><li><a href="/">Home</a></li>${trail.map((c, i) => {
    const isLast = i === trail.length - 1;
    return (isLast && endsHere)
      ? `<li aria-current="page">${escapeHtml(c.label)}</li>`
      : `<li><a href="${c.href}">${escapeHtml(c.label)}</a></li>`;
  }).join('')}${endsHere ? '' : `<li aria-current="page">${escapeHtml(h1)}</li>`}</ol></nav>`;

  const storeSplit = ['Amazon', 'Flipkart'].map(store => {
    const count = deals.filter(d => d.store === store).length;
    return `<tr><td>${escapeHtml(store)}</td><td>${count}</td><td>${deals.length ? Math.round((count / deals.length) * 100) : 0}%</td></tr>`;
  }).join('');

  // Google only honours FAQPage markup whose answers are visible on the page, so
  // this block has to ship alongside the schema below rather than be built and dropped.
  const faqHtml = faqHtmlBlock(faq);

  const proseHtml = `
<section class="prose" aria-labelledby="about-${slug}">
<h2 id="about-${slug}">${escapeHtml(h1)} on ${escapeHtml(SITE_NAME)}</h2>
<p>${escapeHtml(lede)}</p>
${extraProse}
<h3>Store split right now</h3>
<table><thead><tr><th>Store</th><th>Live deals</th><th>Share</th></tr></thead><tbody>${storeSplit}</tbody></table>
<p>Snapshot built ${escapeHtml(snapshotDate)}. Prices, stock and offers change without notice — always confirm the final amount at checkout.</p>
${faqHtml}
</section>`;

  const schema = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebPage',
        '@id': `${SITE_URL}${path}#webpage`,
        url: `${SITE_URL}${path}`,
        name: title,
        description,
        isPartOf: { '@id': `${SITE_URL}/#website` },
        breadcrumb: { '@id': `${SITE_URL}${path}#breadcrumb` },
        primaryImageOfPage: `${SITE_URL}/og-image.png`,
        inLanguage: 'en-IN'
      },
      breadcrumbSchema(breadcrumbTrail),
      itemListSchema(`${h1} — live deals`, description, shown, path),
      {
        '@type': 'WebSite',
        '@id': `${SITE_URL}/#website`,
        url: `${SITE_URL}/`,
        name: SITE_NAME,
        description: `Live tech deals from Amazon.in and Flipkart in one place, refreshed every ${REFRESH_MINUTES} minutes.`,
        inLanguage: 'en-IN',
        publisher: { '@id': `${SITE_URL}/#org` }
      },
      {
        '@type': 'Organization',
        '@id': `${SITE_URL}/#org`,
        name: SITE_NAME,
        url: `${SITE_URL}/`,
        logo: { '@type': 'ImageObject', url: `${SITE_URL}/og-image.png`, width: 1200, height: 630 }
      },
      ...(faq && faq.length ? [faqSchemaNode(faq, path)] : [])
    ]
  };

  return `<!doctype html>
<html lang="en-IN">
<head>
${renderHead({ title, description, path })}
<script type="application/ld+json">
${JSON.stringify(schema)}
</script>
<style>
${TOKENS}
${BASE_CSS}
</style>
</head>
<body>
${renderNav(path)}
<main class="wrap" id="main">
${breadcrumbHtml}
<section class="hero" aria-labelledby="page-title">
<p class="eyebrow">${escapeHtml(spec.eyebrow || 'Live tech deals')}</p>
<h1 id="page-title">${escapeHtml(h1)}</h1>
<p class="lede">${escapeHtml(description)}</p>
</section>
${statsHtml}
<p class="summary">${summary}</p>
<div class="deal-grid">${cards}</div>
${renderDisclosure()}
${links.length ? `<nav class="chipbar" aria-label="Related deal categories">${linkChips}</nav>` : ''}
${proseHtml}
<section class="cta-band" aria-labelledby="cta-${slug}">
<div><h2 id="cta-${slug}">Want the two best deals each morning?</h2><p>Allow notifications and we will send a short digest of the sharpest Amazon &amp; Flipkart discounts once a day. No account, no spam.</p></div>
<a href="/#alerts">Get deal alerts</a>
</section>
</main>
${renderFooter()}
</body>
</html>
`;
}

/** Wipes the directories this generator owns so a dropped slice cannot linger. */
function cleanOwnedPages() {
  for (const slug of OWNED_SLUGS) {
    const dir = path.join(PUBLIC_DIR, slug);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      console.log(`[pages] removed stale /${slug}/`);
    }
  }
}

function writePage(slug, html) {
  const dir = path.join(PUBLIC_DIR, slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), html);
}

function buildCategoryPages(feed, snapshotDate) {
  const written = [];
  for (const category of CATEGORIES) {
    const deals = feed.filter(deal => deal.category === category.key);
    if (deals.length < MIN_PAGE_DEALS) {
      console.log(`[pages] skipped /${category.slug}/ — only ${deals.length} deals`);
      continue;
    }
    const p = priceStats(deals);
    const cheapest = deals.slice().sort((a, b) => dealPrice(a) - dealPrice(b))[0];
    // The category × price children only earn inbound links if the parent lists them —
    // otherwise they are orphans a crawler reaches only through the sitemap.
    const priceLinks = CATEGORY_PRICE_SLICES
      .filter(slice => deals.filter(deal => slice.test(dealPrice(deal))).length >= MIN_PAGE_DEALS)
      .map(slice => `<a href="/${category.slug}/${slice.slug}/">${escapeHtml(slice.label)}</a>`);

    writePage(category.slug, renderPage({
      slug: category.slug,
      title: `${category.title} — ${deals.length} Live Deals Today`,
      h1: category.h1,
      eyebrow: `${category.key} · ${deals.length} live deals`,
      description: category.meta,
      lede: `${category.blurb} Every listing below is a fresh, in-stock deal pulled from Amazon.in and Flipkart — expired ones are dropped automatically, so what you see is still buyable.`,
      crumbs: [category.title],
      breadcrumbTrail: [{ label: category.title, href: `/${category.slug}/` }],
      stats: [
        ['Live deals', String(deals.length)],
        ['From', formatRupees(p.min)],
        ['Median price', formatRupees(p.median)],
        ['Avg. discount', `${p.avgOff}%`]
      ],
      extraProse: `<h3>How we pick these</h3>
<ul>
<li><strong>Fresh only.</strong> Anything a store has dropped is removed, so expired listings never send you to a dead page.</li>
<li><strong>In stock, over ₹1,000.</strong> Sub-₹1,000 accessories are filtered out to keep the signal high.</li>
<li><strong>Both stores, one page.</strong> ${deals.filter(d => d.store === 'Amazon').length} from Amazon.in and ${deals.filter(d => d.store === 'Flipkart').length} from Flipkart, mixed so you see both.</li>
<li><strong>Rebuilt every ${REFRESH_MINUTES} minutes.</strong> The snapshot this page is built from is dated ${escapeHtml(snapshotDate)}.</li>
</ul>
${priceLinks.length ? `<h3>Shop ${escapeHtml(category.key.toLowerCase())} by price</h3>
<p>${priceLinks.join(' &middot; ')}</p>` : ''}`,
      faq: [
        { name: `Are these ${category.key.toLowerCase()} deals still available?`, answer: `They were in stock at the time this page was built on ${snapshotDate}. Stock moves quickly on deal pages, so confirm availability and the final price on the store before you buy.` },
        { ...FRESHNESS_FAQ, name: `How often are ${category.key.toLowerCase()} deals updated?` },
        AFFILIATE_FAQ
      ]
    }, deals, snapshotDate));
    written.push({ slug: category.slug, href: `/${category.slug}/`, priority: '0.9', count: deals.length, title: category.title });
    console.log(`[pages] /${category.slug}/ — ${deals.length} deals (from ${formatRupees(p.min)}, cheapest: ${(cheapest?.title || '').slice(0, 40)})`);
  }
  return written;
}

function buildStorePages(feed, snapshotDate) {
  const written = [];
  for (const store of STORES) {
    const deals = feed.filter(deal => deal.store === store.key);
    if (deals.length < MIN_PAGE_DEALS) {
      console.log(`[pages] skipped /${store.slug}/ — only ${deals.length} deals`);
      continue;
    }
    const p = priceStats(deals);
    const categories = CATEGORIES.map(c => [c.key, deals.filter(d => d.category === c.key).length]).filter(([, n]) => n > 0);
    const catRows = categories.map(([key, n]) => `<tr><td><a href="/${CATEGORIES.find(c => c.key === key).slug}/">${escapeHtml(key)}</a></td><td>${n}</td></tr>`).join('');
    const host = store.key === 'Amazon' ? 'www.amazon.in' : 'www.flipkart.com';

    writePage(store.slug, renderPage({
      slug: store.slug,
      title: `${store.title} — ${deals.length} Live Discounts Today`,
      h1: store.h1,
      eyebrow: `${store.key}.in · ${deals.length} live deals`,
      description: `${deals.length} live ${store.key} deals on ${store.key === 'Amazon' ? 'Amazon.in' : 'Flipkart'} — phones, laptops and electronics, filtered to fresh in-stock discounts and refreshed every ${REFRESH_MINUTES} minutes.`,
      lede: `Every ${store.key === 'Amazon' ? 'Amazon' : 'Flipkart'} deal on this page was read from a public ${host} deal listing in the last ${REFRESH_MINUTES} minutes. Out-of-stock and expired rows are removed before publishing, so the count here is what is actually live.`,
      crumbs: [store.title],
      breadcrumbTrail: [{ label: store.title, href: `/${store.slug}/` }],
      stats: [
        ['Live deals', String(deals.length)],
        ['From', formatRupees(p.min)],
        ['Biggest drop', `${Math.max(...deals.map(d => Number(d.discount) || 0))}%`],
        ['Avg. discount', `${p.avgOff}%`]
      ],
      extraProse: `<h3>${escapeHtml(store.key)} deals by category</h3>
<table><thead><tr><th>Category</th><th>Live deals</th></tr></thead><tbody>${catRows}</tbody></table>
<h3>How this list stays honest</h3>
<ul>
<li>Each row was seen on a public ${host} deal page within the last ${REFRESH_MINUTES} minutes.</li>
<li>Rows priced under ₹1,000 or marked unavailable are dropped before this page is built.</li>
<li>Price, stock and seller are all re-checked at checkout — the store is always the source of truth.</li>
</ul>`,
      faq: [
        { name: `How does ${SITE_NAME} find ${store.key} deals?`, answer: `It reads publicly listed ${host} deal pages, then keeps only rows that are in stock, priced above ₹1,000 and seen within the last ${REFRESH_MINUTES} minutes. Nothing is fetched from a private account or a logged-in session.` },
        { ...FRESHNESS_FAQ, name: `How often are ${store.key} deals updated?` },
        AFFILIATE_FAQ
      ]
    }, deals, snapshotDate));
    written.push({ slug: store.slug, href: `/${store.slug}/`, priority: '0.9', count: deals.length, title: store.title });
    console.log(`[pages] /${store.slug}/ — ${deals.length} deals (avg ${p.avgOff}% off)`);
  }
  return written;
}

function buildPricePages(feed, snapshotDate) {
  const written = [];
  for (const band of PRICE_BANDS) {
    const deals = feed.filter(deal => band.test(dealPrice(deal)));
    if (deals.length < MIN_PAGE_DEALS) {
      console.log(`[pages] skipped /${band.slug}/ — only ${deals.length} deals`);
      continue;
    }
    const p = priceStats(deals);
    const stores = ['Amazon', 'Flipkart'].map(s => [s, deals.filter(d => d.store === s).length]).filter(([, n]) => n > 0);
    const storeRows = stores.map(([s, n]) => `<tr><td>${escapeHtml(s)}</td><td>${n}</td></tr>`).join('');

    writePage(band.slug, renderPage({
      slug: band.slug,
      title: `${band.title} — ${deals.length} Live Deals`,
      h1: band.h1,
      eyebrow: `${deals.length} live deals`,
      description: `${deals.length} live tech deals ${band.h1.replace(/^Tech deals |^Premium deals /, '').toLowerCase()} from Amazon.in and Flipkart, refreshed every ${REFRESH_MINUTES} minutes.`,
      lede: `A price-banded view of the live feed: ${deals.length} in-stock deals that fall inside this range, sorted by the size of the discount. Prices and stock change constantly, so confirm at the store.`,
      crumbs: [band.title],
      breadcrumbTrail: [{ label: band.title, href: `/${band.slug}/` }],
      stats: [
        ['Live deals', String(deals.length)],
        ['Cheapest', formatRupees(p.min)],
        ['Priciest', formatRupees(p.max)],
        ['Avg. discount', `${p.avgOff}%`]
      ],
      extraProse: `<h3>Where these come from</h3>
<table><thead><tr><th>Store</th><th>Live deals in range</th></tr></thead><tbody>${storeRows}</tbody></table>
<p>Want the full picture rather than one price band? <a href="/">Browse every live deal</a>, or jump to a category: ${CATEGORIES.map(c => `<a href="/${c.slug}/">${escapeHtml(c.key)}</a>`).join(', ')}.</p>`,
      faq: [
        { name: `What counts as a deal under this price?`, answer: `Any in-stock Amazon.in or Flipkart listing priced inside this range that was seen in a public deal page within the last ${REFRESH_MINUTES} minutes and is listed above ₹1,000. Everything below ₹1,000 is filtered out as too small to be a meaningful discount.` },
        { ...FRESHNESS_FAQ, name: 'How often are these price-band deals updated?' },
        AFFILIATE_FAQ
      ]
    }, deals, snapshotDate));
    written.push({ slug: band.slug, href: `/${band.slug}/`, priority: band.slug === 'under-10000' ? '0.9' : '0.8', count: deals.length, title: band.title });
    console.log(`[pages] /${band.slug}/ — ${deals.length} deals (${formatRupees(p.min)}–${formatRupees(p.max)})`);
  }
  return written;
}

/**
 * A brand slice. Same machinery as a category page — cards, stats, FAQ, schema — with a
 * narrower matcher, because "samsung deals" is a search with a brand in it and a category
 * page can never rank for it.
 */
function buildBrandPages(feed, snapshotDate) {
  const written = [];
  for (const brand of BRANDS) {
    const deals = feed.filter(deal => brand.test.test(deal.title));
    if (deals.length < MIN_BRAND_DEALS) {
      console.log(`[pages] skipped /${brand.slug}/ — only ${deals.length} deals`);
      continue;
    }
    const p = priceStats(deals);
    const byCategory = CATEGORIES
      .map(c => [c, deals.filter(d => d.category === c.key).length])
      .filter(([, n]) => n > 0);
    const catRows = byCategory
      .map(([c, n]) => `<tr><td><a href="/${c.slug}/">${escapeHtml(c.key)}</a></td><td>${n}</td></tr>`)
      .join('');
    const best = deals.slice().sort((a, b) => (Number(b.discount) || 0) - (Number(a.discount) || 0))[0];
    const amazon = deals.filter(d => d.store === 'Amazon').length;

    writePage(brand.slug, renderPage({
      slug: brand.slug,
      title: `${brand.key} Deals — ${deals.length} Live Discounts Today`,
      h1: `${brand.key} deals`,
      eyebrow: `${brand.key} · ${deals.length} live deals`,
      description: `Live ${brand.key} deals from Amazon.in and Flipkart — ${deals.length} in-stock products from ${formatRupees(p.min)}, up to ${Math.round(Number(best?.discount) || 0)}% off, refreshed every ${REFRESH_MINUTES} minutes.`,
      lede: `${deals.length} ${brand.key} listings that are actually reduced right now, read from public Amazon.in and Flipkart deal pages and filtered to in-stock rows. The deepest discount today is ${Math.round(Number(best?.discount) || 0)}% off, and prices start at ${formatRupees(p.min)}.`,
      crumbs: [`${brand.key} deals`],
      breadcrumbTrail: [{ label: `${brand.key} deals`, href: `/${brand.slug}/` }],
      stats: [
        ['Live deals', String(deals.length)],
        ['From', formatRupees(p.min)],
        ['Median price', formatRupees(p.median)],
        ['Avg. discount', `${p.avgOff}%`]
      ],
      extraProse: `<h3>${escapeHtml(brand.key)} deals by category</h3>
<table><thead><tr><th>Category</th><th>Live deals</th></tr></thead><tbody>${catRows}</tbody></table>
<h3>How this brand page is built</h3>
<ul>
<li><strong>Matched on the listing title.</strong> Rows are grouped by the product name the store publishes, so a ${escapeHtml(brand.key)} product sold by a third-party seller still counts as ${escapeHtml(brand.key)}.</li>
<li><strong>Both stores.</strong> ${amazon} from Amazon.in and ${deals.length - amazon} from Flipkart. Prices and stock change without notice — the store is the source of truth.</li>
<li><strong>Refreshed every ${REFRESH_MINUTES} minutes.</strong> Anything that sells out or expires drops off the next rebuild.</li>
</ul>`,
      faq: [
        { name: `Are these the cheapest ${brand.key} prices right now?`, answer: `They were the best-priced in-stock ${brand.key} listings at the time this page was built on ${snapshotDate}. Prices move through the day, so confirm the final amount on the store before you buy.` },
        { ...FRESHNESS_FAQ, name: `How often are ${brand.key} deals updated?` },
        AFFILIATE_FAQ
      ]
    }, deals, snapshotDate));
    written.push({ slug: brand.slug, href: `/${brand.slug}/`, priority: '0.8', count: deals.length, title: `${brand.key} deals` });
    console.log(`[pages] /${brand.slug}/ — ${deals.length} deals (from ${formatRupees(p.min)}, avg ${p.avgOff}% off)`);
  }
  return written;
}

/**
 * A product-family slice (smartwatches, earbuds, TVs…). These cut across the store
 * categories, which is exactly how a shopper searches — nobody types "Electronics deals"
 * when they want a smartwatch.
 */
function buildSubcategoryPages(feed, snapshotDate) {
  const written = [];
  for (const sub of SUBCATEGORIES) {
    const deals = feed.filter(deal => sub.test.test(deal.title));
    if (deals.length < MIN_PAGE_DEALS) {
      console.log(`[pages] skipped /${sub.slug}/ — only ${deals.length} deals`);
      continue;
    }
    const p = priceStats(deals);
    const amazon = deals.filter(d => d.store === 'Amazon').length;
    const within = CATEGORY_PRICE_SLICES
      .map(slice => [slice.label, deals.filter(d => slice.test(dealPrice(d))).length])
      .filter(([, n]) => n > 0)
      .map(([label, n]) => `<tr><td>${escapeHtml(label)}</td><td>${n}</td></tr>`)
      .join('');

    writePage(sub.slug, renderPage({
      slug: sub.slug,
      title: `${sub.title} — ${deals.length} Live Deals Today`,
      h1: sub.h1,
      eyebrow: `${sub.key} · ${deals.length} live deals`,
      description: `${deals.length} live ${sub.key.toLowerCase()} deals from Amazon.in and Flipkart, from ${formatRupees(p.min)}, refreshed every ${REFRESH_MINUTES} minutes.`,
      lede: `${sub.blurb} ${deals.length} in-stock listings on this page, from ${formatRupees(p.min)}, with an average discount of ${p.avgOff}%.`,
      crumbs: [sub.h1],
      breadcrumbTrail: [{ label: sub.h1, href: `/${sub.slug}/` }],
      stats: [
        ['Live deals', String(deals.length)],
        ['From', formatRupees(p.min)],
        ['Median price', formatRupees(p.median)],
        ['Avg. discount', `${p.avgOff}%`]
      ],
      extraProse: `<h3>${escapeHtml(sub.key)} deals by price</h3>
<table><thead><tr><th>Price band</th><th>Live deals</th></tr></thead><tbody>${within}</tbody></table>
<p>${amazon} listings come from Amazon.in and ${deals.length - amazon} from Flipkart. Because these products span the store's own categories, the same page pulls from the mobiles, laptops and electronics feeds alike.</p>`,
      faq: [
        { name: `What counts as a ${sub.key.toLowerCase()} deal here?`, answer: `Any in-stock Amazon.in or Flipkart listing whose title names a ${sub.key.toLowerCase()} product, priced above ₹1,000, and seen on a public deal page in the last ${REFRESH_MINUTES} minutes.` },
        { ...FRESHNESS_FAQ, name: `How often are these ${sub.key.toLowerCase()} deals updated?` },
        AFFILIATE_FAQ
      ]
    }, deals, snapshotDate));
    written.push({ slug: sub.slug, href: `/${sub.slug}/`, priority: '0.8', count: deals.length, title: sub.title });
    console.log(`[pages] /${sub.slug}/ — ${deals.length} deals (from ${formatRupees(p.min)})`);
  }
  return written;
}

/**
 * Category × price pages. "Mobile under 15000" is a query with both a category and a cap
 * in it; a category page carries no price and a price page carries no category, so neither
 * can rank for it. These pages carry both in the title, H1 and copy.
 */
function buildCategoryPricePages(feed, snapshotDate) {
  const written = [];
  for (const category of CATEGORIES) {
    const inCategory = feed.filter(deal => deal.category === category.key);
    const noun = CATEGORY_NOUN[category.key] || category.key.toLowerCase();

    for (const slice of CATEGORY_PRICE_SLICES) {
      const deals = inCategory.filter(deal => slice.test(dealPrice(deal)));
      if (deals.length < MIN_PAGE_DEALS) continue;
      const slug = `${category.slug}/${slice.slug}`;
      const p = priceStats(deals);
      const amazon = deals.filter(d => d.store === 'Amazon').length;
      const h1 = `${noun.charAt(0).toUpperCase()}${noun.slice(1)} ${slice.label}`;

      writePage(slug, renderPage({
        slug,
        title: `${noun.charAt(0).toUpperCase()}${noun.slice(1)} ${slice.label} — ${deals.length} Live Deals`,
        h1,
        eyebrow: `${category.key} · ${deals.length} live deals`,
        description: `${deals.length} live ${noun} ${slice.label} on Amazon.in and Flipkart, from ${formatRupees(p.min)}, refreshed every ${REFRESH_MINUTES} minutes.`,
        lede: `${deals.length} in-stock ${noun} priced ${slice.label} right now, sorted by how much the price has dropped. The cheapest is ${formatRupees(p.min)} and the average saving is ${p.avgOff}%.`,
        crumbs: [category.title, h1],
        breadcrumbTrail: [
          { label: category.title, href: `/${category.slug}/` },
          { label: h1, href: `/${slug}/` }
        ],
        stats: [
          ['Live deals', String(deals.length)],
          ['Cheapest', formatRupees(p.min)],
          ['Priciest', formatRupees(p.max)],
          ['Avg. discount', `${p.avgOff}%`]
        ],
        extraProse: `<h3>Is this a real price band?</h3>
<p>Every row here is an in-stock listing whose current price falls ${slice.label}, read from a public Amazon.in or Flipkart deal page in the last ${REFRESH_MINUTES} minutes. ${amazon} come from Amazon.in and ${deals.length - amazon} from Flipkart.</p>
<p>Want the whole category instead? See <a href="/${category.slug}/">all ${escapeHtml(category.title.toLowerCase())}</a>${PRICE_BANDS.some(b => b.slug === slice.slug) ? `, or every deal in this price range across categories: <a href="/${slice.slug}/">${escapeHtml(slice.label)} site-wide</a>` : ''}.</p>`,
        faq: [
          { name: `Are all of these ${noun} really ${slice.label}?`, answer: `Yes — each card on this page was priced ${slice.label} at the time of the last build. Prices move constantly, so confirm the final amount at checkout.` },
          { ...FRESHNESS_FAQ, name: 'How often are these deals updated?' },
          AFFILIATE_FAQ
        ]
      }, deals, snapshotDate));
      written.push({ slug, href: `/${slug}/`, priority: '0.7', count: deals.length, title: h1 });
      console.log(`[pages] /${slug}/ — ${deals.length} deals (${formatRupees(p.min)}–${formatRupees(p.max)})`);
    }
  }
  return written;
}

/**
 * The one page that is not a deal list. Search engines and (more importantly) people use
 * it to work out who is behind a price-comparison site, and Google's quality raters look
 * for exactly this: who runs it, how the data is produced, how money is made, and how to
 * complain. Kept static and short — nothing here changes between builds but the counts.
 */
function buildAboutPage(feed, snapshotDate) {
  const path = '/about/';
  const title = `About ${SITE_NAME} — how the deals are found`;
  const description = `Who runs ${SITE_NAME}, how the Amazon.in and Flipkart deal feed is built and refreshed, how affiliate links work, and how to get in touch.`;
  const amazon = feed.filter(d => d.store === 'Amazon').length;

  const schema = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'AboutPage',
        '@id': `${SITE_URL}${path}#webpage`,
        url: `${SITE_URL}${path}`,
        name: title,
        description,
        isPartOf: { '@id': `${SITE_URL}/#website` },
        inLanguage: 'en-IN'
      },
      {
        '@type': 'Organization',
        '@id': `${SITE_URL}/#org`,
        name: SITE_NAME,
        url: `${SITE_URL}/`,
        email: 'menofreact2@gmail.com',
        logo: { '@type': 'ImageObject', url: `${SITE_URL}/og-image.png`, width: 1200, height: 630 }
      },
      breadcrumbSchema([{ label: 'About', href: path }])
    ]
  };

  const html = `<!doctype html>
<html lang="en-IN">
<head>
${renderHead({ title, description, path })}
<script type="application/ld+json">
${JSON.stringify(schema)}
</script>
<style>
${TOKENS}
${BASE_CSS}
</style>
</head>
<body>
${renderNav(path)}
<main class="wrap" id="main">
<nav class="crumbs" aria-label="Breadcrumb"><ol><li><a href="/">Home</a></li><li aria-current="page">About</li></ol></nav>
<section class="hero" aria-labelledby="page-title">
<p class="eyebrow">About this site</p>
<h1 id="page-title">How ${escapeHtml(SITE_NAME)} works</h1>
<p class="lede">An independent tracker that puts live Amazon.in and Flipkart discounts on one page — and nothing else.</p>
</section>
<section class="prose">
<h2 id="what">What this site is</h2>
<p>${escapeHtml(SITE_NAME)} reads publicly visible deal and search listings from Amazon.in and Flipkart, keeps the rows that are in stock and above ₹1,000, and ranks them by how far the price has dropped. There is no account, no wallet and no checkout: every card links straight to the store listing, and the purchase happens there.</p>
<p>At the most recent build the feed held <strong>${feed.length} live listings</strong> — ${amazon} from Amazon.in and ${feed.length - amazon} from Flipkart — rebuilt from a snapshot dated ${escapeHtml(snapshotDate)}.</p>

<h2 id="how">How the feed is built</h2>
<ul>
<li><strong>Read, not scraped on demand.</strong> A scheduled job re-reads both stores roughly every ${REFRESH_MINUTES} minutes and republishes the snapshot the pages are built from.</li>
<li><strong>Fresh only.</strong> Out-of-stock rows and anything that has dropped off the store expire out of the feed on their own.</li>
<li><strong>Sanity-checked.</strong> Listings under ₹1,000, listings whose crossed-out price is implausible, and listings with no product name are dropped before publishing.</li>
<li><strong>Sorted by discount.</strong> Categories, brands and price bands are cut from the same feed, so a count on a landing page always matches what the feed holds for that slice.</li>
</ul>

<h2 id="money">How the site makes money</h2>
<p>Some outbound links are affiliate links. As an Amazon Associate, this site earns from qualifying purchases. Flipkart links carry the store's own affiliate parameters where available. Commission never changes the price you pay, and no brand can pay to appear in the feed or to move up a ranking.</p>

<h2 id="privacy">Privacy</h2>
<p>No account is needed to use this site, and there is no analytics script, no advertising pixel and no tracking cookie. The deal-alert feature is opt-in: if you allow browser notifications, the browser's push endpoint is stored in Cloudflare KV so the daily digest can be delivered, and turning notifications off removes it. Like any site on Cloudflare, standard request logs (IP, user agent, timestamp) exist for security and abuse prevention.</p>

<h2 id="contact">Contact</h2>
<p>Corrections, takedowns and press questions: <a href="mailto:menofreact2@gmail.com">menofreact2@gmail.com</a>. If a listing is wrong or expired, include the product link and it is removed at the next rebuild.</p>
<p class="note">Prices, stock and offers change without notice. Always confirm the final amount at checkout on Amazon.in or Flipkart.</p>
</section>
</main>
${renderFooter()}
</body>
</html>
`;
  writePage('about', html);
  console.log('[pages] /about/ — who, how, privacy, contact');
  return { slug: 'about', href: path, priority: '0.5', count: 0, title: 'About' };
}

/**
 * The homepage, built from the same pool as every landing page.
 *
 * This is the page that matters most for search, and it used to ship with zero
 * cards: the grid and the ItemList were injected by JavaScript that a crawler
 * never runs. Baking the real cards in means the live feed and the indexed page
 * are the same markup, and the runtime only swaps the contents on refresh.
 *
 * The runtime hooks (toolbar, spotlight, alerts) are rendered server-side with
 * their current markup, then replaced by the feed script once deals load.
 */
function buildHomePage(feed, snapshotDate) {
  const ranked = feed.slice().sort((a, b) => (b.discount || 0) - (a.discount || 0));
  const shown = ranked.slice(0, MAX_CARDS_PER_PAGE);
  const amazon = feed.filter(d => d.store === 'Amazon').length;
  const flipkart = feed.length - amazon;
  const stats = priceStats(feed);
  const cheapest = ranked.length ? ranked[ranked.length - 1] : null;

  const title = `${SITE_NAME} — Live Amazon & Flipkart Deals`;
  const description = `Live tech deals from Amazon.in and Flipkart on one page — ${feed.length} phones, laptops, earbuds and TVs in stock right now, from ${formatRupees(stats.min)}. Rebuilt throughout the day.`;
  // SERPs truncate near 60 characters, and SITE_NAME already contains both store
  // names, so repeating them after the dash only wastes the visible part of the title.
  const seoTitle = `${SITE_NAME} — ${feed.length} Live Deals`;

  const cards = shown.length
    ? shown.map(renderDealCard).join('\n')
    : '<div class="state"><h3>The feed is rebuilding</h3><p>No listings in this snapshot yet. Try refreshing in a moment.</p></div>';

  // Deepest discount first: the hottest flagship becomes the marquee card beside
  // the headline, the rest line up as the rail below. The picker itself is
  // untouched, so build and runtime still agree slot for slot.
  const heroCardHtml = ({ tag, deal }, flame) => `<a class="hero-card${flame ? ' hero-lead' : ''}" href="${escapeHtml(affiliateUrl(deal.url))}" target="_blank" rel="sponsored noopener noreferrer">
<div class="hero-media">${deal.image ? `<img src="${escapeHtml(deal.image)}" alt="${escapeHtml(deal.title)}" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : '<span class="image-fallback">Image unavailable</span>'}</div>
<div class="hero-info">${flame ? `<span class="hero-chips"><span class="hero-flame">Hottest deal right now</span><span class="hero-tag">${escapeHtml(tag)}</span></span>` : `<span class="hero-tag">${escapeHtml(tag)}</span>`}<h3>${escapeHtml(deal.title)}</h3><div class="hero-price"><span class="hero-now">${escapeHtml(deal.price)}</span>${deal.originalPrice ? `<span class="hero-was">${escapeHtml(deal.originalPrice)}</span>` : ''}${deal.discount ? `<span class="hero-off">${escapeHtml(`${Math.round(deal.discount)}% off`)}</span>` : ''}</div><div class="hero-cta"><span>${escapeHtml(deal.store)}</span><span>Grab deal &nearr;</span></div></div>
</a>`;
  const rankedPicks = pickSpotlight(feed).slice()
    .sort((a, b) => (Number(b.deal.discount) || 0) - (Number(a.deal.discount) || 0));
  const leadHtml = rankedPicks.length ? heroCardHtml(rankedPicks[0], true) : '';
  const rest = rankedPicks.slice(1);

  // The hero carries the headline *and* the live flagship products, so a visitor sees
  // real discounted hardware above the fold instead of a slogan and a scroll.
  const spotlightHtml = rest.length
    ? `<div class="spotlight" id="spotlight">
<div class="spotlight-head"><h2 class="spotlight-title" id="spotlight-title">More flagship deals</h2><p class="spotlight-note">One deepest-discount pick per brand, live from both stores.</p></div>
<div class="spotlight-grid" id="spotlight-grid">${rest.map(pick => heroCardHtml(pick, false)).join('\n')}</div>
</div>`
    : '<div class="spotlight" id="spotlight" hidden><div class="spotlight-grid" id="spotlight-grid"></div></div>';

  const chips = [
    { href: '/mobiles/', label: 'Mobiles', count: feed.filter(d => d.category === 'Mobiles').length },
    { href: '/laptops/', label: 'Laptops', count: feed.filter(d => d.category === 'Laptops').length },
    { href: '/electronics/', label: 'Electronics', count: feed.filter(d => d.category === 'Electronics').length },
    { href: '/amazon/', label: 'Amazon', count: amazon },
    { href: '/flipkart/', label: 'Flipkart', count: flipkart },
    { href: '/under-10000/', label: 'Under ₹10k', count: feed.filter(d => dealPrice(d) < 10000).length }
  ]
    .filter(chip => chip.count >= MIN_PAGE_DEALS)
    .map(chip => `<a class="chip" href="${chip.href}">${escapeHtml(chip.label)} <span class="chip-n">${chip.count}</span></a>`)
    .join('\n');

  const schema = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        '@id': `${SITE_URL}/#website`,
        url: `${SITE_URL}/`,
        name: SITE_NAME,
        description,
        inLanguage: 'en-IN',
        publisher: { '@id': `${SITE_URL}/#org` }
      },
      {
        '@type': 'Organization',
        '@id': `${SITE_URL}/#org`,
        name: SITE_NAME,
        url: `${SITE_URL}/`,
        logo: { '@type': 'ImageObject', url: `${SITE_URL}/og-image.png`, width: 1200, height: 630 }
      },
      {
        '@type': 'CollectionPage',
        '@id': `${SITE_URL}/#page`,
        url: `${SITE_URL}/`,
        name: seoTitle,
        description,
        isPartOf: { '@id': `${SITE_URL}/#website` },
        about: { '@type': 'Thing', name: 'Discounted electronics deals on Amazon.in and Flipkart' },
        inLanguage: 'en-IN',
        mainEntity: itemListSchema('Live tech deals', description, shown, '/')
      },
      faqSchemaNode(homeFaq(), '/')
    ]
  };

  return `<!doctype html>
<html lang="en-IN">
<head>
${renderHead({ title: seoTitle, description, path: '/', ogTitle: title, ogDescription: description })}
<script type="application/ld+json">
${JSON.stringify(schema)}
</script>
<style>
${TOKENS}
${BASE_CSS}
${HOME_CSS}
</style>
</head>
<body>
${renderNav('/')}
<main class="wrap" id="main">
<section class="hero" aria-labelledby="hero-title">
<div class="hero-top">
<div class="hero-copy">
<p class="eyebrow">Amazon.in &middot; Flipkart &middot; one page</p>
<h1 id="hero-title">Live tech deals,<br><span>without the hunt.</span></h1>
<p class="lede">Live discount listings from Amazon.in and Flipkart, rebuilt throughout the day. Expired and out-of-stock deals drop off automatically, so what you see is still buyable.</p>
</div>
<div class="hero-lead-slot" id="hero-lead">${leadHtml}</div>
</div>
${spotlightHtml}
</section>
${renderStats([
    ['Live deals', String(feed.length)],
    ['Amazon / Flipkart', `${amazon} / ${flipkart}`],
    ['Starting at', stats.min ? formatRupees(stats.min) : '—'],
    ['Avg. discount', `${stats.avgOff}%`]
  ])}
<section class="toolbar" aria-label="Deal controls">
<label class="sr-only" for="query">Search deals by product</label><input class="search" id="query" type="search" placeholder="Search phones, laptops, earbuds…" autocomplete="off">
<div class="toolbar-actions"><button class="refresh" id="refresh" type="button">Refresh now</button><button class="pause" id="pause" type="button" aria-pressed="false">Pause updates</button></div>
<div class="refresh-meta"><span class="status"><span class="dot" id="dot"></span><span id="status-text" role="status" aria-live="polite">Showing the last saved snapshot</span></span><span id="updated">Rebuilt ${escapeHtml(snapshotDate)}</span></div>
</section>
<section class="alerts" id="alerts" aria-labelledby="alerts-title" hidden>
<div class="alerts-text"><p class="eyebrow">Deal alerts</p><h2 id="alerts-title">Get 2 handpicked deals every morning.</h2><p>Allow notifications and we send the two best Amazon &amp; Flipkart deals once a day. No account, no spam, off any time.</p></div>
<div class="alerts-actions"><button class="alerts-btn" id="alerts-enable" type="button">Allow notifications</button><button class="alerts-btn ghost" id="alerts-disable" type="button" hidden>Turn off</button><span class="alerts-state" id="alerts-state" role="status" aria-live="polite"></span></div>
</section>
<p class="summary"><strong>${shown.length}</strong> of ${feed.length} live deals shown, reshuffled on every refresh${feed.length > shown.length ? ' &middot; browse the category pages below for the rest' : ''}.</p>
<div class="deal-grid" id="deal-grid">${cards}</div>
<nav class="chipbar" aria-label="Browse deals by category, store and price">${chips}</nav>
${renderDisclosure()}
<section class="prose" aria-labelledby="about-title">
<h2 id="about-title">About ${escapeHtml(SITE_NAME)}</h2>
<p>${escapeHtml(SITE_NAME)} is a free, independent tracker that shows live discounts from Amazon.in and Flipkart on one page. It reads public deal and search listings for phones, laptops, tablets, earbuds, smart watches, televisions and cameras, then ranks them by how much the price has dropped. There is no account, no app and no middleman: every card links straight to the marketplace listing.</p>
<h3>How the deal feed works</h3>
<ul>
<li><strong>Rebuilt throughout the day.</strong> A scheduled job re-reads both stores and republishes this page with whatever is live.</li>
<li><strong>Fresh only.</strong> Out-of-stock and expired listings are removed before publishing, and anything under ${escapeHtml(formatRupees(MIN_DEAL_PRICE))} is filtered out to keep the signal high.</li>
<li><strong>Both stores mixed in.</strong> ${amazon} Amazon.in deals and ${flipkart} Flipkart deals on one page, so you are not locked into one marketplace.</li>
<li><strong>Search and filter.</strong> Narrow by store, by category, or by typing a product name.</li>
</ul>
${faqHtmlBlock(homeFaq())}
<p class="note">Cheapest live listing at build time: ${cheapest ? escapeHtml(cheapest.price) : '—'}. Snapshot built ${escapeHtml(snapshotDate)}.</p>
</section>
<section class="cta-band" aria-labelledby="cta-alerts">
<div><h2 id="cta-alerts">Want the two best deals each morning?</h2><p>Allow notifications and we will send a short digest of the sharpest Amazon &amp; Flipkart discounts once a day. No account, no spam.</p></div>
<a href="/#alerts">Get deal alerts</a>
</section>
</main>
${renderFooter()}
${HOMEPAGE_RUNTIME}
</body>
</html>
`;
}

/** Convenience wrapper so main() can log what the homepage actually shipped. */
function buildHomePageWithStats(feed, snapshotDate) {
  const html = buildHomePage(feed, snapshotDate);
  return {
    html,
    count: (html.match(/class="deal"/g) || []).length,
    schemaCount: (html.match(/"@type"/g) || []).length
  };
}

/** The sitemap carries the homepage plus every page that actually shipped. */
function writeSitemap(extraPages, feed, snapshotDate) {
  const isoDate = snapshotDate.slice(0, 10);
  const total = feed.length;
  const bestOff = feed.length ? Math.round(Math.max(...feed.map(d => Number(d.discount) || 0))) : 0;

  const entries = [
    { loc: `${SITE_URL}/`, priority: '1.0', changefreq: 'hourly' },
    ...extraPages.map(page => ({ loc: `${SITE_URL}${page.href}`, priority: page.priority, changefreq: 'hourly' }))
  ];

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries.map(entry => `  <url>
    <loc>${entry.loc}</loc>
    <lastmod>${isoDate}</lastmod>
    <changefreq>${entry.changefreq}</changefreq>
    <priority>${entry.priority}</priority>
  </url>`).join('\n')}
</urlset>
`;

  fs.writeFileSync(path.join(PUBLIC_DIR, 'sitemap.xml'), xml);
  console.log(`[pages] sitemap.xml — ${entries.length} URLs, lastmod ${isoDate}`);
  console.log(`[pages] feed: ${total} live deals, best discount ${bestOff}%`);
  return entries.length;
}

function main() {
  const snapshot = loadSnapshot();
  if (!snapshot) process.exit(0);

  const feed = feedFromSnapshot(snapshot);
  const amazon = publishable(snapshot?.amazon?.deals);
  const flipkart = publishable(snapshot?.flipkart?.deals);
  const snapshotDate = new Date(snapshot.updatedAt || Date.now()).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

  console.log(`[pages] snapshot ${snapshotDate} — pool ${feed.length} (cap ${MAX_DEALS}); amazon ${amazon.length}, flipkart ${flipkart.length}`);

  // Drop owned directories first: a slice that fell below the threshold this run
  // must not leave an indexable page behind from the previous one.
  cleanOwnedPages();

  // Which brand and product-family pages this run will actually cut, so the footer links
  // only pages that exist instead of pointing at a soft 404.
  setLiveSlugs([
    ...BRANDS.filter(brand => feed.filter(d => brand.test.test(d.title)).length >= MIN_BRAND_DEALS).map(brand => brand.slug),
    ...SUBCATEGORIES.filter(sub => feed.filter(d => sub.test.test(d.title)).length >= MIN_PAGE_DEALS).map(sub => sub.slug)
  ]);

  // The homepage first: it is the highest-value page and the only one a crawler
  // was previously getting zero cards from.
  const home = buildHomePageWithStats(feed, snapshotDate);
  fs.writeFileSync(path.join(PUBLIC_DIR, 'index.html'), home.html);
  console.log(`[pages] index.html — ${home.count} cards, ${home.schemaCount} schema nodes`);

  const pages = [
    ...buildCategoryPages(feed, snapshotDate),
    ...buildStorePages(feed, snapshotDate),
    ...buildPricePages(feed, snapshotDate),
    ...buildBrandPages(feed, snapshotDate),
    ...buildSubcategoryPages(feed, snapshotDate),
    ...buildCategoryPricePages(feed, snapshotDate),
    buildAboutPage(feed, snapshotDate)
  ];

  const urls = writeSitemap(pages, feed, snapshotDate);
  console.log(`[pages] built ${pages.length} landing pages, ${urls} sitemap URLs`);
}

main();
