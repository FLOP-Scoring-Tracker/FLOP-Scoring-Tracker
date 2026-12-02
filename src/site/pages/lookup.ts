import type { SiteData } from '../build.ts';
import { page } from '../html.ts';

/** `lookup.html?a=<address>`: the browser finds the address in holders.json and flags.json (site-assets/app.js). */
export function lookupPage(d: SiteData): string {
  const body = `<section aria-labelledby="lk-h" class="intro">
  <h1 id="lk-h">Look up an address</h1>
  <p class="lede">The rank and vouchers of any agent wallet, from the data of the last update. Flagged wallets link to their page.</p>
</section>
<section class="section">
  <form class="controls" action="lookup.html" method="get" role="search">
    <div class="field">
      <label for="lookup-a">Address</label>
      <input id="lookup-a" name="a" type="search" autocomplete="off" spellcheck="false" class="mono" required>
    </div>
    <div class="buttons"><button type="submit">Look up</button></div>
  </form>
  <div id="lookup-result" class="card lookup-result" aria-live="polite" hidden></div>
  <noscript><p class="muted">The lookup runs in your browser and needs JavaScript. The data is in <a href="data/holders.json">holders.json</a>.</p></noscript>
</section>`;
  return page({ title: 'Lookup', root: '', name: 'lookup', lastSuccess: d.meta?.lastSuccess, staleAfterHours: d.rules.staleAfterHours, body });
}
