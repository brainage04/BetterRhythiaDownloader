const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { JSDOM } = require("jsdom");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const manifest = JSON.parse(read("manifest.json"));
const script = read(manifest.content_scripts[0].js[0]);

// Three cards and one menu link of https://www.rhythia.com/maps, and what the site's API answered
// for those maps, both saved on 2026-12-24. A card is a link with the mapper's link inside it, which
// the site builds in script and an HTML parser would split, so the page is saved as XHTML.
const PAGE = read("test/fixtures/maps-page.xhtml");
const LISTING = JSON.parse(read("test/fixtures/getBeatmaps.json"));

const OTHER_LIST_MAP = { id: 42, beatmapFile: "https://static.rhythia.com/other-list.rhm" };
const WAIT_LIMIT_MS = 5000;

function openSite(address, { storageBlocked = false } = {}) {
  const { window } = new JSDOM(PAGE, {
    url: address,
    contentType: "application/xhtml+xml",
    runScripts: "outside-only"
  });
  const { document, localStorage } = window;
  if (storageBlocked) {
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new window.DOMException("Access is denied for this document.", "SecurityError");
      }
    });
  }
  const site = { document, localStorage, asked: [], opened: [] };
  window.open = (url) => void site.opened.push(url);
  window.fetch = async (_url, { body }) => {
    const wanted = JSON.parse(body);
    site.asked.push(wanted);
    const beatmaps =
      wanted.page === 1 && wanted.showExplicit !== false ? LISTING.beatmaps : [OTHER_LIST_MAP];
    return Response.json({ ...LISTING, beatmaps });
  };
  window.eval(script);
  // The page and the extension have separate JavaScript objects in Chrome, so the site's own call
  // never runs a function that the extension put on its copy of history.
  site.changeAddress = (address) =>
    window.History.prototype.pushState.call(window.history, null, "", address);
  site.showCards = (...ids) => {
    document.querySelector("main").innerHTML = ids
      .map((id) => `<a href="/maps/${id}"></a>`)
      .join("");
  };
  site.card = (id) => site.document.querySelector(`a[href="/maps/${id}"]`);
  site.buttonOf = async (id) => {
    const giveUp = Date.now() + WAIT_LIMIT_MS;
    while (!site.card(id).querySelector("button[aria-label=Download]")) {
      assert.ok(Date.now() < giveUp, `the card of map ${id} has no download button`);
      await delay(10);
    }
    return site.card(id).querySelector("button[aria-label=Download]");
  };
  return site;
}

test("every map card gets one button that downloads its map without opening the card", async () => {
  const site = openSite("https://www.rhythia.com/maps");
  let followed = 0;
  site.document.addEventListener("click", () => (followed += 1));

  for (const map of LISTING.beatmaps) {
    const button = await site.buttonOf(map.id);
    const notCancelled = button.dispatchEvent(
      new site.document.defaultView.MouseEvent("click", { bubbles: true, cancelable: true })
    );
    assert.equal(site.opened.at(-1), map.beatmapFile);
    assert.equal(notCancelled, false, "the browser would follow the card's link");
  }
  assert.equal(followed, 0, "the site would open the card");
  assert.equal(
    site.document.querySelectorAll("button[aria-label=Download]").length,
    LISTING.beatmaps.length
  );
});

test("the cards get buttons after the site changes the page or hides explicit maps", async () => {
  const changes = {
    "next page": (site) => site.changeAddress("/maps?page=2"),
    "Show explicit off": (site) => site.localStorage.setItem("maps_show_explicit", "false")
  };
  for (const [name, change] of Object.entries(changes)) {
    const site = openSite("https://www.rhythia.com/maps");
    await site.buttonOf(LISTING.beatmaps[0].id);

    change(site);
    site.showCards(OTHER_LIST_MAP.id);
    (await site.buttonOf(OTHER_LIST_MAP.id)).click();
    assert.deepEqual(site.opened, [OTHER_LIST_MAP.beatmapFile], name);
  }
});

test("the cards get buttons when the user blocks the site's storage", async () => {
  const site = openSite("https://www.rhythia.com/maps", { storageBlocked: true });
  await site.buttonOf(LISTING.beatmaps[0].id);
});

test("a filtered list is asked for with the filters the site puts in the address", async () => {
  const site = openSite(
    "https://www.rhythia.com/maps?filter=nabokov&status=UNRANKED&minStars=5&maxStars=7&author=a&tags=jumps&sort=playCount&sortDirection=asc"
  );
  await site.buttonOf(LISTING.beatmaps[0].id);
  assert.deepEqual(site.asked, [
    {
      session: "",
      page: 1,
      textFilter: "nabokov",
      authorFilter: "a",
      tagsFilter: "jumps",
      minStars: 5,
      maxStars: 7,
      status: "UNRANKED",
      sort: "playCount",
      sortDirection: "asc",
      showExplicit: true
    }
  ]);
});
