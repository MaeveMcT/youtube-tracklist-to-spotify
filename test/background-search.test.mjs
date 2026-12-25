import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM, VirtualConsole } from "jsdom";

async function loadBackground(searchItems, options = {}) {
  const script = await readFile("dist/background.js", "utf8");
  const dom = new JSDOM("<!doctype html>", {
    runScripts: "outside-only",
    virtualConsole: new VirtualConsole(),
    url: "moz-extension://youtube-tracklist-to-spotify/background.html",
  });
  let onMessage;
  dom.window.Headers = Headers;
  dom.window.fetch = options.fetch || (async () => new Response(JSON.stringify({ tracks: { items: searchItems } }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  }));
  const storage = {
    spotifyClientId: "client-id",
    spotifyTokens: { access_token: "token", expires_at: Date.now() + 60_000 },
    ...options.storage,
  };
  dom.window.browser = {
    tabs: { onRemoved: { addListener: () => {} } },
    runtime: { onMessage: { addListener: listener => { onMessage = listener; } } },
    identity: { getRedirectURL: () => "https://example.test/callback" },
    storage: {
      local: {
        get: async () => ({ ...storage }),
        set: async values => Object.assign(storage, values),
        remove: async keys => {
          for (const key of Array.isArray(keys) ? keys : [keys]) delete storage[key];
        },
      },
    },
  };
  dom.window.eval(script);
  return { dom, sendMessage: message => onMessage(message, {}) };
}

test("checks a playlist for duplicates before adding a track", async () => {
  let postCount = 0;
  const { dom, sendMessage } = await loadBackground([], {
    storage: { spotifyPlaylistId: "playlist-id", spotifyPlaylistName: "DJ Sets" },
    fetch: async (url, init = {}) => {
      if (init.method === "POST") postCount++;
      if (init.method !== "POST") {
        assert.match(url, /fields=items\(item\(uri\)\)%2Cnext/);
      }
      const body = init.method === "POST"
        ? { snapshot_id: "snapshot" }
        : { items: [{ item: { uri: "spotify:track:duplicate" } }], next: null };
      return new Response(JSON.stringify(body), { status: 200 });
    },
  });

  try {
    const duplicate = await sendMessage({ type: "spotify:add-track", uri: "spotify:track:duplicate" });
    assert.equal(duplicate.duplicate, true);
    assert.equal(postCount, 0);

    const added = await sendMessage({
      type: "spotify:add-track",
      uri: "spotify:track:duplicate",
      allowDuplicate: true,
    });
    assert.equal(added.duplicate, false);
    assert.equal(postCount, 1);
  } finally {
    dom.window.close();
  }
});

test("saves a track to Liked Songs only after a successful opted-in playlist add", async () => {
  const requests = [];
  let failPlaylist = false;
  let failLibrary = false;
  const uri = "spotify:track:example";
  const { dom, sendMessage } = await loadBackground([], {
    storage: {
      spotifyPlaylistId: "playlist-id",
      spotifyTokens: {
        access_token: "token", expires_at: Date.now() + 60_000,
        scope: "playlist-modify-private user-library-modify",
      },
    },
    fetch: async (url, init) => {
      const path = new URL(url);
      requests.push(init.method || "GET");
      if (init.method === "POST") {
        assert.equal(path.pathname, "/v1/playlists/playlist-id/items");
        assert.deepEqual(JSON.parse(init.body), { uris: [uri] });
        return new Response(null, { status: failPlaylist ? 403 : 201 });
      }
      if (init.method === "PUT") {
        assert.equal(path.pathname, "/v1/me/library");
        assert.equal(path.searchParams.get("uris"), uri);
        return new Response(null, { status: failLibrary ? 403 : 200 });
      }
      return Response.json({ items: [{ item: { uri } }], next: null });
    },
  });
  const message = { type: "spotify:add-track", uri, addToLikedSongs: true };

  try {
    assert.equal((await sendMessage(message)).duplicate, true);
    assert.deepEqual(requests.splice(0), ["GET"]);

    const confirmed = { ...message, allowDuplicate: true };
    assert.equal((await sendMessage(confirmed)).liked, true);
    assert.deepEqual(requests.splice(0), ["POST", "PUT"]);

    await sendMessage({ ...confirmed, addToLikedSongs: false });
    assert.deepEqual(requests.splice(0), ["POST"]);

    failPlaylist = true;
    await assert.rejects(sendMessage(confirmed), /Spotify API error 403/);
    assert.deepEqual(requests.splice(0), ["POST"]);

    failPlaylist = false;
    failLibrary = true;
    const partial = await sendMessage(confirmed);
    assert.equal(partial.ok, true);
    assert.equal(partial.liked, false);
    assert.match(partial.likedError, /Spotify API error 403/);
    assert.deepEqual(requests, ["POST", "PUT"]);
  } finally {
    dom.window.close();
  }
});

test("asks existing Spotify connections to reconnect before an opted-in add", async () => {
  const { dom, sendMessage } = await loadBackground([], {
    storage: { spotifyPlaylistId: "playlist-id" },
    fetch: async () => assert.fail("Spotify should not be called without the required scope"),
  });

  try {
    await assert.rejects(sendMessage({
      type: "spotify:add-track", uri: "spotify:track:example", addToLikedSongs: true,
    }), /Reconnect Spotify/);
  } finally {
    dom.window.close();
  }
});

test("caches Spotify playlists and only reloads them when refreshed", async () => {
  let fetchCount = 0;
  const { dom, sendMessage } = await loadBackground([], {
    fetch: async () => {
      fetchCount++;
      return new Response(JSON.stringify({
        items: [{ id: "playlist-1", name: "DJ Sets", owner: { display_name: "Maeve" } }],
        next: null,
      }), { status: 200 });
    },
  });

  try {
    const first = await sendMessage({ type: "spotify:get-playlists" });
    const second = await sendMessage({ type: "spotify:get-playlists" });
    const refreshed = await sendMessage({ type: "spotify:get-playlists", forceRefresh: true });

    assert.equal(first.cached, false);
    assert.equal(second.cached, true);
    assert.equal(refreshed.cached, false);
    assert.equal(fetchCount, 2);
    assert.equal(second.playlists[0].name, "DJ Sets");
  } finally {
    dom.window.close();
  }
});

test("marks a base track as low confidence when the requested remix is unavailable", async () => {
  const { dom, sendMessage } = await loadBackground([{
    uri: "spotify:track:base",
    id: "base",
    name: "Before I Wake",
    artists: [{ name: "Headhunterz" }, { name: "Vertile" }],
    album: { name: "Before I Wake" },
    external_urls: { spotify: "https://open.spotify.com/track/base" },
  }]);

  try {
    const result = await sendMessage({
      type: "spotify:search-track",
      track: {
        raw: "Headhunterz & Vertile - Before I Wake (Dimension X Kick Edit)",
        artist: "Headhunterz & Vertile",
        title: "Before I Wake (Dimension X Kick Edit)",
      },
    });

    assert.ok(result.best.score < 0.55, `expected low confidence, got ${result.best.score}`);
  } finally {
    dom.window.close();
  }
});
