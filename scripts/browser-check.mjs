// Run only against a disposable Playwright profile. All site requests are intercepted.
import { chromium } from '../.local-test/node_modules/playwright/index.mjs';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
const root = resolve('.');
const context = await chromium.launchPersistentContext('', {
  channel:'chromium', headless:true,
  args:['--disable-extensions-except='+root, '--load-extension='+root]
});
try {
  const errors = [];
  context.on('weberror', e => errors.push(e.error().message));
  await context.route(/^https?:/, route => route.fulfill({contentType:'text/html',
    body:'<!doctype html><body style="height:50000px"><button>Feed</button><ytd-watch-flexy><span id="related">Suggestions</span></ytd-watch-flexy></body>'}));
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const page = context.pages()[0];
  const extension = worker.url().replace('background.js','');
  console.log('Worker ready');
  page.on('pageerror', e => console.error(e.message)); page.on('console', msg => console.log(msg.text()));
  await page.goto(extension+'options.html#settings');
  page.setDefaultTimeout(6000);
  await page.waitForSelector('#save:enabled');
  await page.locator('[value=block]').check();
  for (const [name,n] of Object.entries({minutes:1,changes:4,cooldown:1})) {
    await page.locator('[name='+name+']').fill(String(n));
  }
  await page.click('#save');
  await page.waitForFunction(() => document.querySelector('#mode').textContent.includes('Automatic'));
  console.log('Automatic cooldown enabled on disposable profile');
  const scenarios = {
    reddit:['https://www.reddit.com/r/example/', 'https://www.reddit.com/r/example/comments/123/example/'],
    instagram:['https://www.instagram.com/reels/', 'https://www.instagram.com/direct/inbox/'],
    youtube:['https://www.youtube.com/shorts/example', 'https://www.youtube.com/watch?v=tutorial']
  };
  const site = process.argv[2] || 'reddit';
  const [feed, allowed] = scenarios[site];
  await page.goto(feed);
  const blocked = () => page.evaluate(() => document.documentElement.lastElementChild.tagName === 'DIV');
  for (let i=0;i<17;i++) {
    await page.mouse.wheel(0,300);
    await page.waitForTimeout(4100);
    if (await blocked()) break;
  }
  assert(await blocked(), 'Expected modal');
  await page.screenshot({path:'.local-test/'+site+'-block.png'});
  await page.keyboard.press('Escape');
  await page.reload();
  await page.waitForTimeout(1000);
  assert(await blocked(), 'Expected modal after reload');
  await page.goto(allowed);
  await page.waitForTimeout(1000);
  assert(!await blocked());
  if (site === 'youtube') assert(await page.locator('#related').isHidden());
  const another = await context.newPage();
  await another.goto(feed);
  await another.waitForTimeout(1000);
  assert(await another.evaluate(() => document.documentElement.lastElementChild.tagName === 'DIV'));
  await another.close();
  await page.bringToFront();
  await page.goto(extension+'options.html');
  await page.waitForSelector('#active .notice');
  await page.screenshot({path:'.local-test/'+site+'-dashboard.png'});
  const snapshot = () => page.evaluate(() => chrome.runtime.sendMessage({type:'dashboard'}));
  const data = await snapshot();
  assert.equal(data.detections.length,1);
  assert.equal(data.detections[0].site,site);
  assert(data.sessions.length >= 2);
  console.log(site, 'detection, reload, allowed route, second tab and timeline passed');
  await page.click('[href="#history"]');
  await page.waitForSelector('#rows tr');
  await page.goto(extension+'popup.html');
  await page.waitForSelector('#domains progress');
  if (site !== 'reddit') {
    await page.goto(extension+'options.html#settings');
    await page.waitForSelector('#save:enabled');
    await page.locator('[value=monitor]').check();
    await page.locator('[name=confirm]').fill('CHANGE');
    await page.click('#save');
    await page.waitForFunction(() => document.querySelector('#mode').textContent.includes('Monitoring'));
    assert.deepEqual((await snapshot()).cooldowns,{});
  }
  await page.goto(feed);
  await page.waitForTimeout(1000);
  assert.equal(await blocked(),site === 'reddit');
  await page.waitForFunction(() => document.documentElement.lastElementChild.tagName !== 'DIV',null,{timeout:65000});
  assert.deepEqual(errors,[]);
  console.log('History, popup and cooldown recovery passed');
} finally {
  await context.close();
}
