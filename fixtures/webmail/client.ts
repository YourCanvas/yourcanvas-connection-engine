export function dateLabel(iso: string, now: number, lang: string, timeZone: string): string {
  const at = Date.parse(iso);
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)}m`;
  const dutch = lang.toLowerCase().startsWith("nl");
  const locale = dutch ? "nl-NL" : "en-US";
  const parts = (time: number, options: Intl.DateTimeFormatOptions) => {
    const out: Record<string, string> = {};
    for (const p of new Intl.DateTimeFormat(locale, { timeZone, ...options }).formatToParts(time)) {
      out[p.type] = p.value.replace(/\.$/, "");
    }
    return out;
  };
  const when = parts(at, { year: "numeric", month: "short", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const today = parts(now, { year: "numeric", month: "short", day: "numeric" });
  if (when.year !== today.year) return `${when.day} ${when.month} ${when.year}`;
  if (when.month === today.month && when.day === today.day) return `${dutch ? "Vandaag" : "Today"} ${when.hour}:${when.minute}`;
  return `${when.weekday} ${when.day} ${when.month}`;
}

export function webmailClient(): void {
  type Row = { id: string; from: string; subject: string; receivedAt?: string; unread?: boolean };
  const byId = (id: string) => document.getElementById(id)!;
  const row = (cls: string, r: Row) => {
    const li = document.createElement("li");
    li.className = cls;
    li.dataset.id = r.id;
    for (const [name, text] of [["from", r.from], ["subject", r.subject]]) {
      const span = document.createElement("span");
      span.className = name!;
      span.textContent = text!;
      li.append(span, " ");
    }
    if (r.receivedAt) {
      const time = document.createElement("time");
      time.className = "received";
      time.dateTime = r.receivedAt;
      time.textContent = r.receivedAt.slice(0, 16).replace("T", " ");
      li.append(time);
    }
    return li;
  };
  const postJson = (path: string, body: unknown) =>
    fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((res) => {
      if (!res.ok) throw new Error(`${path}: ${res.status}`);
      return res.json();
    });

  const parts: Record<string, () => void> = {
    all() {
      const box = byId("all");
      const list = byId("all-rows");
      let next: number | null = 0;
      let loading = false;
      const load = async () => {
        if (loading || next === null) return;
        loading = true;
        const batch = (await (await fetch(`/api/all?from=${next}`)).json()) as { rows: Row[]; next: number | null };
        for (const r of batch.rows) {
          const li = row("mail", r);
          li.style.height = "48px";
          list.append(li);
        }
        while (list.children.length > 20) {
          const first = list.firstElementChild as HTMLElement;
          const height = first.offsetHeight;
          first.remove();
          box.scrollTop -= height;
        }
        next = batch.next;
        if (next === null) byId("all-end").hidden = false;
        loading = false;
      };
      box.addEventListener("scroll", () => {
        if (box.scrollTop + box.clientHeight >= box.scrollHeight - 60) void load();
      });
      void load();
    },
    updates() {
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      for (const time of document.querySelectorAll<HTMLTimeElement>("time.when")) {
        time.textContent = dateLabel(time.dateTime, Date.now(), navigator.language, timeZone);
      }
    },
    starred() {
      const list = byId("starred");
      postJson("/api/rows/starred", { page: 0 }).then(
        ({ rows }: { rows: Row[] }) => {
          if (!rows.length) list.insertAdjacentHTML("afterend", `<p id="starred-empty">No starred messages.</p>`);
          for (const r of rows) {
            const li = row("starred", r);
            if (r.unread) {
              const button = document.createElement("button");
              button.className = "mark-read";
              button.textContent = "Mark read";
              button.onclick = () => void postJson("/api/sync", { op: "markRead", id: r.id }).then(() => button.remove());
              li.append(" ", button);
            }
            list.append(li);
          }
        },
        () => list.insertAdjacentHTML("afterend", `<p id="starred-error">Could not load starred messages.</p>`),
      );
      postJson("/api/sync", { op: "counts" }).then(
        (c: { inbox: { total: number; unread: number } }) => (byId("counts").textContent = `Inbox: ${c.inbox.unread} unread of ${c.inbox.total}`),
        () => {},
      );
    },
    snoozed() {
      const list = byId("snoozed");
      const show = (batch: number) =>
        fetch(`/api/snoozed?batch=${batch}`)
          .then((res) => res.json())
          .then(({ rows }: { rows: Row[] }) => list.append(...rows.map((r) => row("snoozed", r))));
      void show(1).then(() => show(2));
    },
    compose() {
      const form = byId("compose-form") as HTMLFormElement;
      const fields = () => new URLSearchParams(new FormData(form) as unknown as Record<string, string>);
      if (form.dataset.inPage !== undefined) {
        form.addEventListener("submit", (event) => {
          event.preventDefault();
          fetch("/send", { method: "POST", headers: { "x-in-page": "1" }, body: fields() })
            .then((res) => res.text())
            .then((receipt) => {
              form.insertAdjacentHTML("afterend", receipt);
              form.remove();
              setInterval(() => void postJson("/api/sync", { op: "counts" }).catch(() => {}), 100);
              if (form.dataset.onLeave !== undefined) addEventListener("pagehide", () => navigator.sendBeacon(form.dataset.onLeave || "/api/commit", "{}"));
            });
        });
      }
      if (form.dataset.autosave === undefined) return;
      const status = byId("draft-status");
      let draft = "";
      let timer: ReturnType<typeof setTimeout> | undefined;
      form.addEventListener("input", () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          const body = fields();
          if (draft) body.set("draft", draft);
          fetch("/api/draft", { method: "POST", body })
            .then((res) => res.json())
            .then(
              (saved: { id: string }) => ((draft = saved.id), (status.textContent = "Draft saved")),
              () => (status.textContent = "Draft not saved"),
            );
        }, 300);
      });
    },
    write() {
      const form = byId("write-form") as HTMLFormElement;
      const entry = byId("to-entry") as HTMLInputElement;
      entry.addEventListener("keydown", (event) => {
        if ((event.key !== "Enter" && event.key !== "Tab") || !entry.value.trim()) return;
        event.preventDefault();
        for (const address of entry.value.split(",").map((a) => a.trim()).filter((a) => a)) {
          const chip = document.createElement("span");
          chip.className = "chip";
          chip.textContent = address;
          byId("to-chips").append(chip);
        }
        entry.value = "";
      });
      const chips = (id: string) => [...byId(id).querySelectorAll(".chip")].map((c) => c.textContent).join(", ");
      form.addEventListener("submit", () => {
        (form.elements.namedItem("to") as HTMLInputElement).value = chips("to-chips");
        (form.elements.namedItem("cc") as HTMLInputElement).value = chips("cc-chips");
        (form.elements.namedItem("body") as HTMLInputElement).value = byId("body").innerText;
      });
    },
  };
  parts[document.body.dataset.page ?? ""]?.();
}
