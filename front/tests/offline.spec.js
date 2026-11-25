import { expect, test } from "@playwright/test";

// Offline behaviour against a small in-memory stand-in for the API, so each test can
// decide what the server knows, when it answers, and what it refuses.
const USER = {
  _id: "u1",
  name: "Test User",
  email: "test@example.com",
  emailVerified: true,
  encryptedNotesEnabled: true,
};
const DATE = "2026-10-01T10:00:00.000Z";
const note = (_id, title, extra = {}) => ({
  _id,
  title,
  content: `<p>body of ${title}</p>`,
  isEncrypted: false,
  folder: null,
  owner: "u1",
  createdAt: DATE,
  updatedAt: DATE,
  ...extra,
});

// Every test brings its own page and its own API, so they can share the machine.
test.describe.configure({ mode: "parallel" });

let api;

test.beforeEach(async ({ page }) => {
  api = {
    notes: [note("n1", "Groceries", { folder: "f1", folderName: "Home" }), note("n2", "Loose")],
    folders: [{ _id: "f1", name: "Home", owner: "u1" }],
    creates: [],
    updates: [],
    me: 200,
    listDelay: 0,
    // Return a [status, body] to override, "drop" to lose the reply after handling
    // the request, or "down" to never handle it.
    intercept: () => null,
  };

  await page.addInitScript((user) => {
    if (sessionStorage.getItem("seeded")) return;
    sessionStorage.setItem("seeded", "1");
    localStorage.setItem("vichar:session", JSON.stringify(user));
  }, USER);

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const method = request.method();
    const path = new URL(request.url()).pathname.replace(/^.*\/api/, "");
    const body = method === "GET" ? null : request.postDataJSON();
    const override = api.intercept(method, path, body);
    if (override === "down") return route.abort();
    const reply = (status, json) =>
      override === "drop" ? route.abort() : route.fulfill({ status, json });
    if (Array.isArray(override)) return reply(...override);

    if (path === "/auth/me") {
      return api.me === 200
        ? reply(200, { user: USER })
        : reply(api.me, { message: "no" });
    }
    if (path === "/auth/logout") return reply(200, {});
    if (path === "/folders") {
      return reply(200, {
        folders: api.folders.map((f) => ({
          ...f,
          noteCount: api.notes.filter((n) => n.folder === f._id).length,
        })),
        unfiledCount: api.notes.filter((n) => !n.folder).length,
      });
    }
    if (path === "/notes" && method === "GET") {
      const snapshot = structuredClone(api.notes);
      await new Promise((resolve) => setTimeout(resolve, api.listDelay));
      return reply(200, snapshot);
    }
    if (path === "/notes" && method === "POST") {
      api.creates.push(body);
      const existing = api.notes.find((n) => n.clientId === body.clientId);
      if (existing) return reply(200, { note: existing });
      if (body.folder && !api.folders.some((f) => f._id === body.folder)) {
        return reply(404, { message: "Folder not found" });
      }
      const now = new Date().toISOString();
      const created = note(`s${api.creates.length}`, body.title, {
        content: body.content,
        folder: body.folder,
        clientId: body.clientId,
        createdAt: now,
        updatedAt: now,
      });
      api.notes.unshift(created);
      return reply(201, { note: created });
    }
    const target = api.notes.find((n) => path === `/notes/${n._id}`);
    if (!target) return reply(404, { message: "Note not found" });
    if (method === "GET") return reply(200, target);
    if (method === "DELETE") {
      api.notes = api.notes.filter((n) => n !== target);
      return reply(200, {});
    }
    api.updates.push({ path, ...body });
    if (body.baseUpdatedAt && body.baseUpdatedAt !== target.updatedAt) {
      return reply(409, { message: "changed", note: target });
    }
    Object.assign(target, {
      title: body.title,
      content: body.content,
      updatedAt: new Date().toISOString(),
    });
    return reply(200, { note: target });
  });
});

const card = (page, title) => page.getByRole("heading", { name: title, exact: true });
const editor = (page) => page.locator(".tiptap");

// The dev server has no service worker, so the lazily loaded pages are fetched up
// front. The precache does that in production, and is not what is being tested here.
async function openApp(page) {
  await page.goto("/");
  await expect(card(page, "Groceries")).toBeVisible();
  await page.evaluate(() =>
    Promise.all(
      ["CreatePage", "NoteDetailPage", "FolderPage"].map(
        (name) => import(`/src/pages/${name}.jsx`)
      )
    )
  );
}

const sentAs = (title) => () => api.notes.filter((n) => n.title === title).length;

async function writeNote(page, title, { saveToServer = true } = {}) {
  await page.getByRole("link", { name: "New note" }).click();
  // The note page has the same fields; do not type into it on the way out.
  await expect(page.getByRole("heading", { name: "Create New Notes" })).toBeVisible();
  await page.getByPlaceholder("enter note title").fill(title);
  await editor(page).click();
  await page.keyboard.type(`text of ${title}`);
  await page.getByLabel("Save to server").setChecked(saveToServer);
  await page.getByRole("button", { name: "create note", exact: true }).click();
  await expect(card(page, title)).toBeVisible();
}

async function editNote(page, from, to) {
  await page.getByRole("link", { name: from }).click();
  await expect(editor(page)).toBeVisible();
  await page.getByPlaceholder("enter note title").fill(to);
  await page.getByRole("button", { name: "Save Changes" }).click();
}

test("one visit to the home page makes every note and folder readable offline", async ({ page, context }) => {
  await openApp(page);
  await context.setOffline(true);
  await page.getByRole("link", { name: /Loose/ }).click();
  await expect(editor(page)).toContainText("body of Loose");
  await page.getByRole("link", { name: "Back to Notes" }).click();
  await page.locator('a[href="/folder/f1"]').click();
  await expect(page.getByRole("heading", { name: "Home", level: 1 })).toBeVisible();
  await expect(card(page, "Groceries")).toBeVisible();
});

test("a note written offline keeps the folders, then syncs exactly once", async ({ page, context }) => {
  await openApp(page);
  await context.setOffline(true);
  await writeNote(page, "Offline");
  await expect(page.getByRole("heading", { name: "Folders" })).toBeVisible();
  await expect(page.getByText("unsynced")).toBeVisible();
  expect(api.creates).toHaveLength(0);

  await context.setOffline(false);
  await expect(page.getByText("unsynced")).toHaveCount(0);
  await expect(card(page, "Offline")).toHaveCount(1);
  expect(api.creates).toHaveLength(1);
});

test("a listing requested before the sync finished does not hide the synced note", async ({ page, context }) => {
  await openApp(page);
  await context.setOffline(true);
  await writeNote(page, "Race");
  api.listDelay = 1000;
  await context.setOffline(false);
  await expect.poll(() => api.creates.length).toBe(1);
  await page.waitForTimeout(2500);
  await expect(card(page, "Race")).toHaveCount(1);
});

test("a save the server never received is queued and sent on retry", async ({ page }) => {
  await openApp(page);
  api.intercept = (method) => (method === "POST" ? "down" : null);
  await writeNote(page, "Unreachable");
  await expect(page.getByText("1 change waiting to sync")).toBeVisible();

  api.intercept = () => null;
  await page.getByRole("button", { name: "retry" }).click();
  await expect.poll(sentAs("Unreachable")).toBe(1);
  await expect(page.getByText("waiting to sync")).toHaveCount(0);
});

test("a stopped sync retries by itself", async ({ page }) => {
  await page.clock.install();
  await openApp(page);
  api.intercept = (method) => (method === "POST" ? "down" : null);
  await writeNote(page, "Patient");
  await expect(page.getByText("1 change waiting to sync")).toBeVisible();
  api.intercept = () => null;
  await page.clock.fastForward(16_000);
  await expect.poll(sentAs("Patient")).toBe(1);
  await expect(page.getByText("waiting to sync")).toHaveCount(0);
});

test("a create whose reply was lost is not duplicated", async ({ page }) => {
  await openApp(page);
  api.intercept = (method) => (method === "POST" ? "drop" : null);
  await writeNote(page, "Echo");
  expect(api.creates).toHaveLength(1);

  api.intercept = () => null;
  await page.getByRole("button", { name: "retry" }).click();
  await expect.poll(() => api.creates.length).toBe(2);
  await expect(page.getByText("waiting to sync")).toHaveCount(0);
  expect(api.creates[0].clientId).toBe(api.creates[1].clientId);
  expect(api.notes.filter((n) => n.title === "Echo")).toHaveLength(1);
  await expect(card(page, "Echo")).toHaveCount(1);
});

test("a note the server refuses is kept on the device with the reason", async ({ page, context }) => {
  await openApp(page);
  await context.setOffline(true);
  await writeNote(page, "Refused");
  api.intercept = (method) => (method === "POST" ? [413, { message: "Too large" }] : null);
  await context.setOffline(false);
  await expect(page.getByText("not synced")).toHaveAttribute("title", /Too large/);
  await page.reload();
  await expect(card(page, "Refused")).toBeVisible();
});

test("a note whose folder was deleted elsewhere is saved without it", async ({ page, context }) => {
  await openApp(page);
  await context.setOffline(true);
  await page.locator('a[href="/folder/f1"]').click();
  await page.locator('a[href="/create?folder=f1"]').click();
  await page.getByPlaceholder("enter note title").fill("Orphan");
  await editor(page).click();
  await page.keyboard.type("text");
  await page.getByRole("button", { name: "create note", exact: true }).click();
  await expect(card(page, "Orphan")).toBeVisible();

  api.folders = [];
  api.notes = api.notes.filter((n) => n.folder !== "f1");
  await context.setOffline(false);
  await expect.poll(() => api.notes.find((n) => n.title === "Orphan")?.folder).toBe(null);
});

test("an offline edit does not overwrite a newer edit from another device", async ({ page, context }) => {
  await openApp(page);
  await context.setOffline(true);
  await editNote(page, /Loose/, "Mine");
  await expect(card(page, "Mine")).toBeVisible();

  Object.assign(api.notes.find((n) => n._id === "n2"), {
    title: "Theirs",
    updatedAt: "2026-11-01T10:00:00.000Z",
  });
  await context.setOffline(false);
  await expect(card(page, "Theirs")).toBeVisible();
  await expect(card(page, "Mine (offline edit)")).toBeVisible();
  await expect.poll(sentAs("Mine (offline edit)")).toBe(1);
  expect(sentAs("Theirs")()).toBe(1);
});

test("saving a page still open on a local id updates the note that was synced", async ({ page, context }) => {
  await openApp(page);
  await context.setOffline(true);
  await writeNote(page, "Draft");
  await page.getByRole("link", { name: /Draft/ }).click();
  await page.getByPlaceholder("enter note title").fill("Draft, finished");
  await context.setOffline(false);
  await expect.poll(() => api.creates.length).toBe(1);
  await expect(page.getByText("waiting to sync")).toHaveCount(0);
  await page.getByRole("button", { name: "Save Changes" }).click();
  await expect(card(page, "Draft, finished")).toHaveCount(1);
  await expect.poll(() => api.notes.map((n) => n.title)).toContain("Draft, finished");
  expect(api.notes).toHaveLength(3);
});

test("a rate limit or outage on startup does not sign the user out", async ({ page }) => {
  await openApp(page);
  for (const status of [429, 503]) {
    api.me = status;
    await page.reload();
    await expect(card(page, "Groceries")).toBeVisible();
  }
  api.me = 401;
  await page.reload();
  await expect(page).toHaveURL(/\/login$/);
});

test("an encrypted note is not shown as locked while online", async ({ page }) => {
  api.notes.push(note("n3", "Secret", { isEncrypted: true }));
  await openApp(page);
  await page.getByRole("link", { name: /Secret/ }).click();
  await expect(editor(page)).toContainText("body of Secret");
  await page.getByRole("link", { name: "Back to Notes" }).click();
  await expect(page.getByText("body of Secret")).toBeVisible();
  await page.getByRole("link", { name: /Secret/ }).click();
  await expect(editor(page)).toContainText("body of Secret");
});

test.describe("device-only notes", () => {
  test("stay off the server through refreshes, edits and reloads", async ({ page, context }) => {
    await openApp(page);
    await writeNote(page, "Private", { saveToServer: false });
    await expect(page.getByText("this device", { exact: true })).toBeVisible();
    await expect(page.getByText("waiting to sync")).toHaveCount(0);

    await page.reload();
    await expect(card(page, "Private")).toBeVisible();
    await context.setOffline(true);
    await context.setOffline(false);
    await editNote(page, /Private/, "Private, edited");
    await expect(card(page, "Private, edited")).toHaveCount(1);
    await page.waitForTimeout(500);
    expect(api.creates).toHaveLength(0);
    expect(api.updates).toHaveLength(0);
  });

  test("can be saved to the server from the card", async ({ page }) => {
    await openApp(page);
    await writeNote(page, "Promoted", { saveToServer: false });
    await page.getByRole("button", { name: "Save to server" }).click();
    await expect(page.getByText("Saved to the server", { exact: true })).toBeVisible();
    await expect(page.getByText("this device", { exact: true })).toHaveCount(0);
    await expect(card(page, "Promoted")).toHaveCount(1);
    expect(api.creates).toHaveLength(1);
  });

  test("can be saved to the server from the note page, with unsaved edits", async ({ page }) => {
    await openApp(page);
    await writeNote(page, "Rough", { saveToServer: false });
    await page.getByRole("link", { name: /Rough/ }).click();
    await page.getByPlaceholder("enter note title").fill("Polished");
    await page.getByRole("button", { name: "Save to server" }).click();
    await expect(card(page, "Polished")).toHaveCount(1);
    expect(api.creates.map((c) => c.title)).toEqual(["Polished"]);
  });

  test("marked for the server while offline are sent on reconnect", async ({ page, context }) => {
    await openApp(page);
    await context.setOffline(true);
    await writeNote(page, "Later", { saveToServer: false });
    await page.getByRole("button", { name: "Save to server" }).click();
    await expect(page.getByText("unsynced")).toBeVisible();
    await context.setOffline(false);
    await expect.poll(() => api.creates.length).toBe(1);
    await expect(page.getByText("unsynced")).toHaveCount(0);
  });

  test("are not lost to a logout without a warning", async ({ page }) => {
    await openApp(page);
    await writeNote(page, "Precious", { saveToServer: false });
    await page.getByRole("button", { name: "logout" }).click();
    const dialog = page.locator("dialog[open]");
    await expect(dialog).toContainText("exists only on this device");
    await dialog.getByRole("button", { name: "Cancel" }).first().click();
    await expect(card(page, "Precious")).toBeVisible();

    await page.getByRole("button", { name: "logout" }).click();
    await dialog.getByRole("button", { name: "Delete and log out" }).click();
    await expect(page).toHaveURL(/\/login$/);
  });
});
