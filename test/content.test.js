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

function openSite(
  address,
  { storageBlocked = false, answer = (listing) => Response.json(listing), prepare } = {}
) {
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
    return answer({ ...LISTING, beatmaps }, wanted);
  };
  prepare?.(window);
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
  site.buttonWithUrl = async (id, url) => {
    const buttonFor = () => site.card(id)?.querySelector("button[aria-label=Download]");
    const giveUp = Date.now() + WAIT_LIMIT_MS;
    while (buttonFor()?.dataset.brdDownloadUrl !== url) {
      assert.ok(Date.now() < giveUp, `the card of map ${id} never offered ${url}`);
      await delay(10);
    }
    return buttonFor();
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

test("the cards get buttons after a failed request for the list", async () => {
  const failures = {
    "no connection": () => Promise.reject(new TypeError("Failed to fetch")),
    "server error": () => new Response("", { status: 500 }),
    "API error": () => Response.json({ error: "listing unavailable" })
  };
  for (const fail of Object.values(failures)) {
    let failed = false;
    const site = openSite("https://www.rhythia.com/maps", {
      answer(listing) {
        if (failed) return Response.json(listing);
        failed = true;
        return fail();
      }
    });
    await site.buttonOf(LISTING.beatmaps[0].id);
    assert.equal(site.asked.length, 2);
  }
});

test("a list that keeps failing is asked for a limited number of times", async () => {
  const waits = [];
  const site = openSite("https://www.rhythia.com/maps", {
    answer: () => new Response("", { status: 500 }),
    prepare(window) {
      window.setTimeout = (run, ms) => {
        waits.push(ms);
        return setImmediate(run);
      };
      window.clearTimeout = clearImmediate;
    }
  });
  await delay(100);
  assert.equal(site.asked.length, waits.length + 1);
  assert.ok(waits.length > 0, "the list is never asked for again");
  site.showCards(LISTING.beatmaps[0].id);
  await delay(100);
  assert.equal(site.asked.length, waits.length + 1, "a page change of the same list asked again");
});

test("leaving a list that failed does not disturb the request for the next one", async () => {
  const PAST_FIRST_RETRY_MS = 1500;
  const site = openSite("https://www.rhythia.com/maps", {
    answer: (listing, { page }) =>
      page === 1
        ? new Response("", { status: 500 })
        : delay(PAST_FIRST_RETRY_MS, Response.json(listing))
  });
  await delay(50);
  site.changeAddress("/maps?page=2");
  site.showCards(OTHER_LIST_MAP.id);
  await site.buttonOf(OTHER_LIST_MAP.id);
  assert.deepEqual(
    site.asked.map(({ page }) => page),
    [1, 2]
  );
});

test("Back and Forward load the list when the cards are already on the page", async () => {
  const site = openSite("https://www.rhythia.com/maps");
  await site.buttonOf(LISTING.beatmaps[0].id);
  site.showCards(OTHER_LIST_MAP.id);
  await delay(50);
  site.changeAddress("/maps?page=2");
  const window = site.document.defaultView;
  window.dispatchEvent(new window.PopStateEvent("popstate"));
  await site.buttonOf(OTHER_LIST_MAP.id);
});

test("a late answer for the previous list leaves the current list's buttons working", async () => {
  let finishFirstList;
  const site = openSite("https://www.rhythia.com/maps", {
    answer: (listing, { page }) =>
      page === 1
        ? {
            ok: true,
            json: () => new Promise((resolve) => (finishFirstList = () => resolve(listing)))
          }
        : Response.json(listing)
  });
  await delay(50);
  site.changeAddress("/maps?page=2");
  site.showCards(OTHER_LIST_MAP.id);
  await site.buttonOf(OTHER_LIST_MAP.id);

  finishFirstList();
  await delay(50);
  site.showCards(OTHER_LIST_MAP.id, LISTING.beatmaps[0].id);
  await site.buttonOf(OTHER_LIST_MAP.id);
  assert.equal(site.card(LISTING.beatmaps[0].id).querySelector("button"), null);
});

test("the button follows a card the site reuses for another map on a new page", async () => {
  const site = openSite("https://www.rhythia.com/maps");
  await site.buttonOf(LISTING.beatmaps[0].id);

  const card = site.card(LISTING.beatmaps[0].id);
  site.changeAddress("/maps?page=2");
  card.setAttribute("href", `/maps/${OTHER_LIST_MAP.id}`);

  const button = await site.buttonWithUrl(OTHER_LIST_MAP.id, OTHER_LIST_MAP.beatmapFile);
  button.click();
  assert.deepEqual(site.opened, [OTHER_LIST_MAP.beatmapFile]);
  assert.equal(site.document.querySelectorAll("button[aria-label=Download]").length, 1);
});

test("an in-place card change updates or removes its button", async () => {
  const site = openSite("https://www.rhythia.com/maps");
  const [first, second] = LISTING.beatmaps;
  await site.buttonOf(first.id);

  const card = site.card(first.id);
  const preview = card.querySelector("button:not([aria-label=Download])");
  card.setAttribute("href", `/maps/${second.id}`);
  await delay(0); // Deliver the href mutation before the next user action.
  card.querySelector("button[aria-label=Download]").click();
  assert.deepEqual(site.opened, [second.beatmapFile]);

  card.setAttribute("href", "/maps/999");
  await delay(0);
  assert.equal(card.querySelector("button[aria-label=Download]"), null);
  assert.equal(preview.isConnected, true);
});

test("buttons from a previous list are removed from cards the new list does not contain", async () => {
  const site = openSite("https://www.rhythia.com/maps");
  await site.buttonOf(LISTING.beatmaps[0].id);

  const reused = site.card(LISTING.beatmaps[0].id);
  site.changeAddress("/maps?page=2");
  reused.setAttribute("href", "/maps/999");
  const other = site.document.createElement("a");
  other.setAttribute("href", `/maps/${OTHER_LIST_MAP.id}`);
  site.document.querySelector("main").append(other);

  await site.buttonOf(OTHER_LIST_MAP.id);
  assert.equal(reused.querySelector("button[aria-label=Download]"), null);
  assert.equal(site.document.querySelectorAll("button[aria-label=Download]").length, 1);
});

test("leaving the maps list removes its buttons without touching page elements", async () => {
  const site = openSite("https://www.rhythia.com/maps");
  await site.buttonOf(LISTING.beatmaps[0].id);
  const pageButton = site.document.createElement("button");
  pageButton.setAttribute("data-brd-download-button", "true");
  site.document.querySelector("main").append(pageButton);

  site.changeAddress("/maps/19975");
  const window = site.document.defaultView;
  window.dispatchEvent(new window.PopStateEvent("popstate"));
  assert.equal(site.document.querySelectorAll("button[aria-label=Download]").length, 0);
  assert.equal(pageButton.isConnected, true);

  site.changeAddress("/maps");
  window.dispatchEvent(new window.PopStateEvent("popstate"));
  await site.buttonOf(LISTING.beatmaps[0].id);
  assert.equal(site.document.querySelectorAll("button[aria-label=Download]").length, 3);
});
