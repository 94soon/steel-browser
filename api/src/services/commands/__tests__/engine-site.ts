/** The pages of the site that the engine is tested with, by path. */
export const fixtures: Record<string, (other: string) => string> = {
  "/basic": () => `<!doctype html><title>Basic</title>
    <h1>Account</h1>
    <label>Name <input id="name"></label>
    <button onclick="document.title = 'saved'">Save</button>
    <a href="/next">Next page</a>`,
  "/counter": () => `<!doctype html><title>Counter</title>
    <button onclick="window.count = (window.count || 0) + 1">Add</button>`,
  "/hold": () => `<!doctype html><title>Hold</title>
    <button onmousedown="busy(this)" onclick="window.count = (window.count || 0) + 1" ondblclick="window.doubled = true">Add</button>
    <p onmousedown="busy(this)">Handle</p>
    <p>Target</p>
    <input aria-label="Keys" onkeydown="busy(this)" onkeyup="window.keyUp = true">
    <script>
      function busy(element) {
        if (element.busied) {
          return;
        }
        element.busied = true;
        const end = Date.now() + 2000;
        while (Date.now() < end) {}
      }
      addEventListener("mousemove", (event) => {
        if (event.buttons) {
          window.dragged = true;
        }
      });
      addEventListener("mouseup", (event) => {
        window.released = event.target.textContent;
      });
    </script>`,
  "/edit": () => `<!doctype html><title>Edit</title>
    <form onsubmit="event.preventDefault(); document.title = ['saved', this.person.value, document.getElementById('notes').textContent].join(' ')">
      <label>Name <input name="person" value="old"></label>
      <div id="notes" contenteditable aria-label="Notes">first draft</div>
      <button>Save</button>
    </form>
    <ul>
      <li><input aria-label="Task" value="Buy milk"> <button onclick="document.title = 'kept ' + this.previousElementSibling.value">Keep</button></li>
    </ul>`,
  "/hover-cover": () => `<!doctype html><title>Hover cover</title>
    <style>
      button { position: absolute; left: 0; top: 0; width: 200px; height: 60px }
      #menu { display: none }
      #save:hover + #menu, #menu:hover { display: block }
    </style>
    <button id="save" onclick="document.title = 'saved'">Save</button>
    <button id="menu" onclick="document.title = 'deleted'">Delete</button>`,
  "/confirm-load": () => `<!doctype html><title>Before</title><p>start</p>
    <script>confirm("Continue?")</script>
    <p id="end">end</p>
    <script>addEventListener("load", () => (document.title = "loaded"))</script>`,
  "/armed": () => `<!doctype html><title>Armed</title><p>Text</p>
    <script>window.arm = (ms) => setTimeout(() => (window.answer = confirm("During?")), ms);</script>`,
  "/key-confirm": () => `<!doctype html><title>Key confirm</title>
    <button onkeydown="if (event.key === ' ') confirm('Sure?')" onkeyup="window.keyUp = true">Go</button>`,
  "/stream-link": () => `<!doctype html><title>Link</title><a href="/stream">Stream</a>`,
  "/fieldset": () => `<!doctype html><title>Fieldset</title>
    <fieldset disabled>
      <label>Size <select><option>S</option><option>M</option></select></label>
      <label>Day <input type="date"></label>
      <label>Name <input></label>
    </fieldset>`,
  "/late-toggle": () => `<!doctype html><title>Late toggle</title>
    <div role="checkbox" aria-checked="false" tabindex="0" aria-label="Late"
      onclick="setTimeout(() => this.setAttribute('aria-checked', String(this.getAttribute('aria-checked') !== 'true')), 400)"
      onkeydown="window.keys = (window.keys || 0) + 1; if (event.key === ' ') this.click()">Late</div>`,
  "/table-item": () => {
    const cells = Array.from(
      { length: 6 },
      (_, row) =>
        `<tr>${Array.from({ length: 8 }, (_, column) => `<td>c${row}${column}</td>`).join(
          "",
        )}</tr>`,
    ).join("");
    return `<!doctype html><title>Table item</title><ul>
      <li><span>Order</span><table><tr><td><table>${cells}</table></td></tr></table>
        <button onclick="document.title = 'opened'">Open</button></li>
      <li>Other</li></ul>`;
  },
  "/pickers": () => `<!doctype html><title>Pickers</title>
    <label>Day <input type="date"></label>
    <label>Slot <input type="time"></label>
    <label>Tint <input type="color"></label>
    <details><summary>More</summary><p>Hidden text</p></details>`,
  "/toggle-row": () => `<!doctype html><title>Toggle row</title>
    <div id="row" style="display: flex; width: 400px; height: 40px">
      <input type="checkbox" aria-label="Pick">
      <button style="flex: 1" onclick="document.title = 'deleted'">Delete</button>
    </div>`,
  "/type-dialog": () => `<!doctype html><title>Type dialog</title>
    <input aria-label="Name" oninput="if (this.value === 'ab') confirm('Stop?')">`,
  "/presentational-frame": () => `<!doctype html><title>Presentational frame</title>
    <iframe role="presentation" srcdoc="<button onclick=&quot;parent.document.title = 'inner'&quot;>Inner</button>"></iframe>`,
  "/tall": () => `<!doctype html><title>Tall</title>
    <div id="tall" style="width: 200px; height: 2000px; background: rgb(255, 0, 0)"></div>`,
  "/shift-keys": () => `<!doctype html><title>Shift keys</title><input aria-label="Field">`,
  "/submit": () => `<!doctype html><title>Submit</title>
    <form onsubmit="event.preventDefault(); document.title = 'submitted'"><input aria-label="Name"></form>`,
  "/far-element": () => `<!doctype html><title>Far element</title>
    <div style="height: 1500px"></div><p id="far">Far</p>`,
  "/hover-leave": () => `<!doctype html><title>Hover leave</title>
    <button style="position: absolute; left: 0; top: 0; width: 200px; height: 60px" onmouseover="location.href = '/hover-landing'" onclick="document.title = 'saved'">Save</button>`,
  "/hover-landing": () => `<!doctype html><title>Landing</title>
    <button style="position: absolute; left: 0; top: 0; width: 200px; height: 60px" onclick="document.title = 'deleted'">Delete</button>`,
  "/recycle-hover": () => `<!doctype html><title>Recycle</title><ul>
      <li><span>Order A</span> <button onmouseover="this.previousElementSibling.textContent = 'Order B'" onclick="document.title = 'deleted ' + this.previousElementSibling.textContent">Delete</button></li>
      <li><span>Order C</span> <button>Archive</button></li>
    </ul>`,
  "/rerender-switch": () => `<!doctype html><title>Rerender</title><div id="host"></div>
    <script>
      let on = false;
      const render = () => {
        document.getElementById("host").innerHTML =
          '<button role="switch" aria-checked="' + on + '">Wifi</button>';
        document.querySelector("[role=switch]").onclick = () => {
          on = !on;
          render();
        };
      };
      render();
    </script>`,
  "/renaming-checkbox": () => `<!doctype html><title>Renaming</title>
    <label><input type="checkbox" onmouseover="this.nextElementSibling.textContent = 'Row B'">
      <span>Row A</span></label>`,
  "/order-row": () => `<!doctype html><title>Orders</title><ul>
      <li><span>Order A</span>
        <button onclick="document.title = 'deleted ' + this.previousElementSibling.textContent">Delete</button></li>
    </ul>`,
  "/leave-link": () => `<!doctype html><title>Leave link</title>
    <button>Touch</button> <a href="/basic">Away</a>
    <script>
      addEventListener("beforeunload", (event) => {
        event.preventDefault();
        event.returnValue = "";
      });
    </script>`,
  "/down-alert": () => `<!doctype html><title>Down alert</title>
    <button onmousedown="alert('down')" onmouseup="window.ups = (window.ups || 0) + 1"
      onclick="document.title = 'clicked'">Down</button>`,
  "/blank": () => "",
  "/to-replace": () => `<!doctype html><title>To replace</title><a href="/replace-early">Go</a>`,
  "/replace-early": () => `<!doctype html><title>Early</title>
    <script>history.replaceState(null, "", location.pathname + "#ready")</script>
    <script src="/blank?ms=1200"></script>
    <p>Loaded</p>`,
  "/popup-later": () => `<!doctype html><title>Popup later</title>
    <button onclick="setTimeout(() => window.open('/basic'), 300); setTimeout(() => document.body.append('ready now'), 900)">Start</button>`,
  "/shadow-text": () => `<!doctype html><title>Shadow text</title><div id="host"></div>
    <script>
      const root = document.getElementById("host").attachShadow({ mode: "open" });
      setTimeout(() => (root.innerHTML = "<p>Shadow hello</p>"), 300);
    </script>`,
  "/busy-hover": () => `<!doctype html><title>Busy hover</title>
    <button onmouseover="const end = Date.now() + 1500; while (Date.now() < end) {}"
      onclick="document.title = 'clicked'">Busy</button>`,
  "/type-fields": () => `<!doctype html><title>Type fields</title>
    <label>Locked <input readonly value="x"></label>
    <label>Day <input id="day" type="date"></label>`,
  "/mixed": () => `<!doctype html><title>Mixed</title>
    <label><input id="mixed" type="checkbox"> Mixed</label>
    <script>
      const box = document.getElementById("mixed");
      box.checked = true;
      box.indeterminate = true;
    </script>`,
  "/vanish": () => `<!doctype html><title>Vanish</title>
    <label>Vanish <input onfocus="this.remove()"></label>`,
  "/cell-input": () => `<!doctype html><title>Cells</title><table>
      <thead><tr><th>Item</th></tr></thead>
      <tbody><tr><td><input aria-label="Qty" value="1"> <button>Go</button></td></tr></tbody>
    </table>`,
  "/secret-closed": () => `<!doctype html><title>Closed</title><div id="host"></div>
    <p>Code: closed-secret-99</p>
    <div contenteditable style="-webkit-text-security: disc">editable-secret-77</div>
    <script>
      const root = document.getElementById("host").attachShadow({ mode: "closed" });
      root.innerHTML = '<input type="password" value="closed-secret-99">';
    </script>`,
  "/clipped": () => `<!doctype html><title>Clipped</title>
    <div style="height: 100px; overflow: clip; margin-top: 20px">
      <button style="display: block; height: 300px; width: 200px"
        onmouseover="document.title = 'hovered'" onclick="document.title = 'clicked'">Tall</button>
    </div>
    <div style="height: 400px">below</div>`,
  "/far": () => `<!doctype html><title>Far</title>
    <div style="height: 2000px"></div>
    <button onclick="document.title = 'clicked'">Far</button>`,
  "/long-cards": () => `<!doctype html><title>Cards</title><div>
      ${["A", "B", "C"]
        .map(
          (name) => `<div><h3>Card ${name}</h3><p>${`Details for card ${name}. `.repeat(30)}</p>
            <button onmouseover="this.parentElement.querySelector('h3').textContent = 'Card Z'"
              onclick="document.title = 'opened ' + this.parentElement.querySelector('h3').textContent">Open</button></div>`,
        )
        .join("")}
    </div>`,
  "/covered-far": () => `<!doctype html><title>Covered far</title>
    <div style="height: 2000px"></div>
    <button id="far" onclick="document.title = 'clicked'">Far</button>
    <div style="position: fixed; inset: 0; background: rgba(0, 0, 0, 0.2)"></div>`,
  "/opener": () => `<!doctype html><title>Opener</title>
    <button onclick="window.open('/basic')">Open</button>`,
  "/replace": () => `<!doctype html>
    <button id="target" onclick="document.title = 'first'">Delete</button>
    <script>
      window.replaceButton = () => {
        const next = document.createElement("button");
        next.textContent = "Delete";
        next.onclick = () => (document.title = "second");
        document.getElementById("target").replaceWith(next);
      };
    </script>`,
  "/cursor": () => `<!doctype html>
    <div id="card" style="cursor: pointer; width: 160px; height: 40px">Open card</div>
    <script>
      window.mutations = 0;
      new MutationObserver((records) => (window.mutations += records.length)).observe(document, {
        attributes: true,
        childList: true,
        subtree: true,
      });
      document.getElementById("card").addEventListener("click", () => (document.title = "card"));
    </script>`,
  "/virtual": () => `<!doctype html>
    <ul id="list"></ul>
    <script>
      const list = document.getElementById("list");
      const labels = [];
      for (let i = 0; i < 3; i++) {
        const item = document.createElement("li");
        const label = document.createElement("span");
        const button = document.createElement("button");
        button.textContent = "Delete";
        button.onclick = () => (document.title = "deleted " + label.textContent);
        item.append(label, button);
        list.append(item);
        labels.push(label);
      }
      let offset = 0;
      const draw = () => labels.forEach((label, i) => (label.textContent = "Item " + (offset + i)));
      window.shift = () => {
        offset += 1;
        draw();
      };
      draw();
    </script>`,
  "/mail-cards": () => `<!doctype html><title>Inbox</title>
    <h1>Inbox</h1>
    <div id="cards"></div>
    <section><div id="notes"></div></section>
    <script>
      let first = 0;
      const cards = document.getElementById("cards");
      const notes = document.getElementById("notes");
      for (let i = 0; i < 3; i++) {
        const card = document.createElement("div");
        card.style.cursor = "pointer";
        card.innerHTML = "<b></b> <span></span>";
        card.onclick = () => (document.title = "open " + card.dataset.id);
        cards.append(card);
        const note = document.createElement("div");
        note.style.cursor = "pointer";
        note.onclick = () => (document.title = "note " + note.dataset.id);
        notes.append(note);
      }
      const render = () => {
        cards.querySelectorAll(":scope > div").forEach((card, i) => {
          card.dataset.id = String(first + i);
          card.querySelector("b").textContent = "Email " + (first + i);
          card.querySelector("span").textContent = "from sender " + (first + i);
        });
        notes.querySelectorAll(":scope > div").forEach((note, i) => {
          note.dataset.id = String(first + i);
          note.textContent = "Note " + (first + i);
        });
      };
      render();
      window.shift = () => {
        first++;
        render();
      };
    </script>`,
  "/article": () => `<!doctype html><title>Article</title>
    <main>
      <article>
        <h1>Release notes</h1>
        <p>The engine now reads a page as Markdown, so an agent can read long text without a snapshot. It keeps links such as <a href="/docs">the docs</a> and lists.</p>
        <ul><li>First point</li><li>Second point</li></ul>
        <p>Sign in with <input type="password" value="hunter2-secret"> and the words hunter2-secret stay hidden.</p>
        <img src="data:image/png;base64,iVBORw0KGgo=" alt="pixel">
      </article>
    </main>`,
  "/pad": () => `<!doctype html><title>Pad</title>
    <div id="pad" style="position: absolute; left: 0; top: 0; width: 400px; height: 300px"></div>
    <input id="field" aria-label="Field" style="position: absolute; left: 0; top: 320px">
    <script>
      window.log = [];
      const pad = document.getElementById("pad");
      for (const type of ["mousedown", "mousemove", "mouseup", "click", "dblclick", "contextmenu", "wheel"]) {
        pad.addEventListener(type, (event) => {
          if (type === "mousemove" && !event.buttons) {
            return;
          }
          window.log.push([type, event.clientX, event.clientY, event.button, event.buttons, event.shiftKey, event.deltaY || 0].join(" "));
          if (type === "contextmenu" || type === "wheel") {
            event.preventDefault();
          }
        }, { passive: false });
      }
    </script>`,
  "/tidy": () => `<!doctype html><title>Tidy</title>
    <form>
      <label>Telephone: <input name="tel"></label>
      <fieldset><legend>Size</legend><label><input type="radio" name="size"> Small</label></fieldset>
    </form>
    <ul><li>First</li><li>Second</li></ul>
    <button>Register</button>
    <p>one<br>two</p>
    <a href="#pages" aria-label="Page 10 of 12">1</a>`,
  "/search": () => `<!doctype html><title>Search</title>
    <button onclick="fetch('/basic?ms=400').then((r) => r.text()).then(() => { document.getElementById('results').innerHTML = '<li>Result one</li><li>Result two</li>'; })">Search</button>
    <button onclick="fetch('/stream').then((r) => r.text()).then(() => { document.title = 'streamed'; })">Slow</button>
    <ul id="results"></ul>`,
  "/rows": () => `<!doctype html>
    <div id="list"></div>
    <script>
      const list = document.getElementById("list");
      const labels = [];
      for (let i = 0; i < 3; i++) {
        const row = document.createElement("div");
        const label = document.createElement("span");
        const button = document.createElement("button");
        button.textContent = "Archive";
        button.onclick = () => (document.title = "archived " + label.textContent);
        row.append(label, button);
        list.append(row);
        labels.push(label);
      }
      let offset = 0;
      const draw = () => labels.forEach((label, i) => (label.textContent = "Order " + (1000 + offset + i)));
      window.shift = () => {
        offset += 1;
        draw();
      };
      window.badge = () => {
        const badge = document.createElement("em");
        badge.textContent = "New";
        labels[0].parentElement.append(badge);
      };
      draw();
    </script>`,
  "/covered": () => `<!doctype html>
    <button onclick="document.title = 'clicked'">Buy</button>
    <div id="overlay" style="position: fixed; inset: 0; background: rgba(0, 0, 0, 0.3)"></div>`,
  "/describe": () => `<!doctype html><title>Describe</title>
    <button data-testid="save">Save</button>
    <button data-test="cancel">Cancel</button>
    <ul>
      <li><button onclick="document.title = 'add-1'">Add</button></li>
      <li><button onclick="document.title = 'add-2'">Add</button></li>
      <li><button id="add-third" onclick="document.title = 'add-3'">Add</button></li>
    </ul>
    <label>Email <input type="email" name="email"></label>
    <input placeholder="Search docs">
    <button id=":r7:">Generated</button>
    <select class="month-select css-1x2y3z"><option>March</option><option>April</option></select>
    <input type="password" aria-label="Password" value="hunter2-secret">
    <span class="leak">hunter2-secret</span>
    <input type="password" aria-label="Pin" value='zq"x\\secret-77'>
    <span class="quoted">zq"x\\secret-77</span>`,
  "/consent": (other) => `<!doctype html><title>Consent</title>
    <iframe id="sp_message_iframe_1504881" title="Consent Message" src="${other}/consent-inner" width="300" height="120"></iframe>
    <iframe src="/inner" width="300" height="120"></iframe>`,
  "/consent-inner": () => `<!doctype html>
    <button onclick="document.body.dataset.accepted = 'yes'">Accept and Continue</button>`,
  "/nested": () => `<!doctype html><title>Nested</title>
    <iframe src="/oopif" width="400" height="220"></iframe>`,
  "/late-frame": () => `<!doctype html><title>Late</title><h1>Late</h1>
    <script>
      setTimeout(() => {
        const frame = document.createElement("iframe");
        frame.title = "Late";
        frame.src = "/inner";
        document.body.append(frame);
      }, 1500);
    </script>`,
  "/shadow-frame": () => `<!doctype html><title>Shadow</title>
    <div id="host"></div>
    <script>
      document.getElementById("host").attachShadow({ mode: "open" }).innerHTML =
        '<iframe src="/inner" width="300" height="120"></iframe>';
    </script>`,
  "/query-frame": () => `<!doctype html><title>Query</title>
    <iframe src="/inner?session=a1b2c3d4e5f6&amp;ts=1730000000" width="300" height="120"></iframe>`,
  "/frame": () => `<!doctype html><h1>Parent</h1>
    <iframe src="/inner" width="300" height="120"></iframe>`,
  "/inner": () => `<!doctype html>
    <button onclick="parent.document.title = 'inner'">Inner</button>`,
  "/oopif": (other) => `<!doctype html><h1>Host</h1>
    <iframe src="${other}/remote" width="300" height="120"></iframe>`,
  "/remote": () => `<!doctype html>
    <button onclick="document.body.dataset.clicked = 'yes'">Remote</button>`,
  "/slow": () => `<!doctype html><title>Slow</title><p>Done</p>`,
  "/forms": () => `<!doctype html><title>Forms</title>
    <input aria-label="Name" value="old">
    <textarea aria-label="Notes"></textarea>
    <div contenteditable="true" aria-label="Editor">draft</div>
    <select aria-label="Size"><option value="s">Small</option><option value="m">Medium</option><option value="l">Large</option></select>
    <select aria-label="Toppings" multiple><option>Cheese</option><option>Olives</option></select>
    <label><input type="checkbox" id="terms"> Accept terms</label>
    <label><input type="checkbox" id="news" style="display: none"><span>Newsletter</span></label>
    <input aria-label="Search" onkeydown="if (event.key === 'Enter') document.title = 'searched ' + this.value">
    <div style="height: 3000px">tall</div>
    <script>
      window.events = [];
      const name = document.querySelector("input");
      for (const type of ["input", "change", "keydown"]) name.addEventListener(type, () => events.push(type));
    </script>`,
  "/reads": () => `<!doctype html><title>Reads</title>
    <h1 id="head" data-kind="title">Hello <b>world</b></h1>
    <input aria-label="Email" value="a@b.c">
    <input type="password" aria-label="Password" value="secret">
    <button disabled>Off</button>
    <button>On</button>
    <input type="checkbox" aria-label="Agree" checked>
    <div id="later"></div>
    <p style="display: none">Hidden text</p>
    <script>
      setTimeout(() => {
        document.getElementById("later").innerHTML = "<button>Ready</button>";
        history.pushState({}, "", "/reads/done");
      }, 300);
    </script>`,
  "/upload": () => `<!doctype html><title>Upload</title>
    <input type="file" aria-label="Single" onchange="document.title = 'got ' + Array.from(this.files).map((file) => file.name + ':' + file.size).join(',')">
    <input type="file" aria-label="Many" multiple onchange="document.title = 'many ' + this.files.length">
    <button>Not a file input</button>`,
  "/drag": () => `<!doctype html><title>Drag</title>
    <div draggable="true" style="width: 80px; height: 40px">Card</div>
    <div id="zone" style="width: 120px; height: 60px; margin-top: 80px">Drop zone</div>
    <script>
      document.querySelector("[draggable]").addEventListener("dragstart", (event) => event.dataTransfer.setData("text/plain", "card"));
      const zone = document.getElementById("zone");
      zone.addEventListener("dragover", (event) => event.preventDefault());
      zone.addEventListener("drop", (event) => {
        event.preventDefault();
        document.title = "dropped " + event.dataTransfer.getData("text/plain");
      });
    </script>`,
  "/secrets": () => `<!doctype html><title>Secrets</title>
    <input aria-label="User" value="jun@steel.dev">
    <input type="password" aria-label="Password" value="hunter2">
    <input aria-label="Vault" value="vault-secret" style="filter: blur(5px); -webkit-text-security: disc">`,
  "/secret-name": () => `<!doctype html><title>Secret name</title>
    <button>Code <input style="-webkit-text-security: disc" value="9876"></button>
    <label>PIN <input style="-webkit-text-security: disc" value="4321"></label>`,
  "/secret-paths": () => `<!doctype html><title>Secret paths</title>
    <label for="other">Use <input style="-webkit-text-security: disc" value="5150"></label>
    <input id="other">
    <button>Code <input style="-webkit-text-security: disc" value="9876"></button>
    <div id="box">Note <textarea style="-webkit-text-security: disc">hunter22</textarea>
      <input type="password" value="pass1234"></div>
    <div style="cursor: pointer">Open<script>window.token = "zzz-script";</script><span hidden>hidden words</span></div>`,
  "/secret-html": () => `<!doctype html><title>Secret HTML</title>
    <div id="box"><input type="password" value="pass&amp;&lt;123">
      <p title="pass&amp;&lt;123">Shown: pass&amp;&lt;123</p></div>`,
  "/secret-textarea": () => `<!doctype html><title>Secret textarea</title>
    <textarea aria-label="Recovery" style="-webkit-text-security: disc">swordfish-42</textarea>
    <button>Paste swordfish-42</button>`,
  "/short-cover": () => `<!doctype html><title>Short cover</title>
    <button onclick="document.title = 'under'">Under</button>
    <button style="position: fixed; inset: 0; opacity: 0.5">PIN
      <input style="-webkit-text-security: disc" value="42"></button>`,
  "/short-secret": () => `<!doctype html><title>Short secret</title>
    <button>PIN <input style="-webkit-text-security: disc" value="42"></button>`,
  "/secret-editable": () => `<!doctype html><title>Secret editable</title>
    <div style="cursor: pointer">Note <span contenteditable style="-webkit-text-security: disc">zqx</span></div>`,
  "/secret-shadow-name": () => `<!doctype html><title>Shadow name</title>
    <button>PIN <span id="host"></span></button>
    <script>
      document.getElementById("host").attachShadow({ mode: "closed" }).innerHTML =
        '<input style="-webkit-text-security: disc" value="qzv">';
    </script>`,
  "/secret-shadow-cover": () => `<!doctype html><title>Shadow cover</title>
    <button onclick="document.title = 'under'">Under</button>
    <button style="position: fixed; inset: 0; opacity: 0.5">PIN <span id="host"></span></button>
    <script>
      document.getElementById("host").attachShadow({ mode: "closed" }).innerHTML =
        '<input style="-webkit-text-security: disc" value="qzv">';
    </script>`,
  "/key-widget": () => `<!doctype html><title>Key widget</title>
    <input aria-label="Logged" onkeydown="log.push('down:' + event.key)" onkeyup="log.push('up:' + event.key)">
    <div role="textbox" tabindex="0" aria-label="Widget" onkeydown="if (event.key.length === 1) this.textContent += event.key"></div>
    <input aria-label="Plain">
    <script>window.log = [];</script>`,
  "/check-popup": () => `<!doctype html><title>Check popup</title>
    <label><input type="checkbox" onclick="event.preventDefault(); window.open('/basic'); setTimeout(() => { const next = this.cloneNode(); next.checked = true; this.replaceWith(next); }, 300)"> Agree</label>`,
  "/chatty": () => `<!doctype html><title>Chatty</title><p>busy</p>
    <script>setInterval(() => fetch("/blank?ms=50").catch(() => {}), 100);</script>`,
  "/deep-frame": (other) => `<!doctype html><title>Deep frame</title>
    <div style="height: 1500px"></div>
    <iframe src="${other}/deep-inner" style="width: 300px; height: 200px"></iframe>`,
  "/deep-inner": () => `<!doctype html><title>Deep inner</title>
    <div style="height: 1500px"></div>
    <button onclick="document.title = 'deep'">Deep</button>`,
  "/close-account": () => `<!doctype html><title>Close account</title>
    <div role="dialog" aria-labelledby="close-title" style="position: fixed; inset: 40px; border: 1px solid">
      <h2 id="close-title" style="margin: 0">Close account</h2>
      <button onclick="document.title = 'closed'" style="position: absolute; inset: 30% 10%">Yes, close it</button>
    </div>`,
  "/close-account-full": () => `<!doctype html><title>Close account</title>
    <div role="dialog" aria-label="Danger zone" style="position: fixed; inset: 40px">
      <button onclick="document.title = 'closed'" style="width: 100%; height: 100%">Yes, close it</button>
    </div>`,
  "/ambiguous": () => `<!doctype html><title>Ambiguous</title>
    <button onclick="document.title = 'first'">Save</button>
    <button onclick="document.title = 'second'">Save</button>
    <button style="display: none" onclick="document.title = 'hidden'">Send</button>
    <button onclick="document.title = 'send'">Send</button>`,
  "/disabled-controls": () => `<!doctype html><title>Disabled</title>
    <button disabled onclick="document.title = 'clicked'">Locked</button>
    <div role="button" tabindex="0" aria-disabled="true" onclick="document.title = 'aria'">Aria locked</div>
    <label><input type="checkbox" disabled> Off</label>
    <input type="file" aria-label="Attach" disabled onchange="document.title = 'attached'">`,
  "/busy-frame": (other) => `<!doctype html><title>Busy frame</title>
    <p>Outer</p>
    <iframe src="${other}/busy-inner"></iframe>`,
  "/busy-inner": () => `<!doctype html><title>Busy inner</title><p>Inner</p>
    <script>setTimeout(() => { const end = Date.now() + 6000; while (Date.now() < end) {} }, 300);</script>`,
  "/secret-markup": () => `<!doctype html><title>Secret markup</title>
    <div id="box">Note <div contenteditable style="-webkit-text-security: disc">qqqq<b>zzzz</b><div>wwww</div></div></div>`,
  "/many-buttons": () => `<!doctype html><title>Many</title>
    ${[1, 2, 3, 4, 5, 6, 7, 8]
      .map((n) => `<button onclick="document.title = this.textContent">B${n}</button>`)
      .join("")}`,
  "/offset-frame": (other) => `<!doctype html><title>Offset frame</title>
    <div style="height: 150px"></div>
    <iframe src="${other}/offset-inner" style="border: 0; width: 300px; height: 100px"></iframe>`,
  "/offset-inner": () => `<!doctype html><title>Offset inner</title><button>Inside</button>`,
  "/prefilled": () => `<!doctype html><title>Prefilled</title>
    <input aria-label="Filled" value="old">
    <textarea aria-label="Notes">old</textarea>
    <div contenteditable aria-label="Editor">old</div>
    <input aria-label="Placed" value="old">`,
  "/hidden-later": () => `<!doctype html><title>Hidden later</title>
    <button id="later" style="display: none" onclick="document.title = 'later'">Later</button>`,
  "/status-row": () => `<!doctype html><title>Status</title>
    <div><span id="status">Saved 3</span> <button onclick="document.title = 'saved'">Save</button></div>`,
  "/secret-cut": () => `<!doctype html><title>Secret cut</title>
    <input type="password" aria-label="Pass" value="hunter2secret">
    <div style="cursor: pointer">${"x".repeat(95)} hunter2secret tail</div>`,
  "/typed-kinds": () => `<!doctype html><title>Kinds</title>
    <input type="email" aria-label="Email" value="old@x.com">
    <input type="number" aria-label="Count" value="12">`,
  "/with-cursor": () => `<!doctype html><title>Cursor</title>
    <div class="item">One</div><div class="item">Two</div>
    <div id="__cursor__" style="position: fixed; top: 0; left: 0; width: 20px; height: 20px; pointer-events: none"></div>`,
  "/frame-history": () => `<!doctype html><title>Frame history</title><p>Outer</p>
    <iframe src="/frame-a" style="width: 300px; height: 100px"></iframe>`,
  "/frame-a": () => `<!doctype html><title>Frame A</title><a href="/frame-b">Next</a>`,
  "/frame-b": () => `<!doctype html><title>Frame B</title><p>B</p>`,
  "/hidden-pair": () => `<!doctype html><title>Hidden pair</title>
    <button style="display: none">Retry</button><button style="display: none">Retry</button>
    <script>window.reveal = () => (document.querySelector("button").style.display = "");</script>`,
  "/hidden-text": () => `<!doctype html><title>Hidden text</title>
    <div id="t"><span style="display: none">hidden words</span></div>`,
  "/card-check": () => `<!doctype html><title>Card check</title>
    <div id="deep" style="cursor: pointer; padding: 8px" onclick="document.title = 'opened'">
      <h3>Card</h3><p>Details</p>
      <div><div><input type="checkbox" style="display: none"></div></div>
      <button onclick="event.stopPropagation()">More</button>
    </div>
    <div id="shallow" style="cursor: pointer; padding: 8px" onclick="document.title = 'opened'">
      <input type="checkbox" style="display: none">
      <h3>Other card</h3>
      <button onclick="event.stopPropagation()">Other</button>
    </div>`,
  "/shadow-label": () => `<!doctype html><title>Shadow label</title>
    <span id="field-label">Phone</span>
    <input aria-labelledby="field-label" oninput="document.title = 'phone ' + this.value">
    <div id="host"></div>
    <script>
      document.getElementById("host").attachShadow({ mode: "open" }).innerHTML =
        '<span id="field-label">Email</span><input aria-labelledby="field-label" oninput="document.title = \\'email \\' + this.value">';
    </script>`,
  "/secret-inner": () => `<!doctype html><title>Secret inner</title>
    <div contenteditable style="-webkit-text-security: disc">alpha<b id="inner">bravo</b>charlie</div>`,
  "/busy-later": () => `<!doctype html><title>Busy later</title><p>Busy</p>
    <script>setTimeout(() => { const end = Date.now() + 6000; while (Date.now() < end) {} }, 300);</script>`,
  "/confirm-now": () =>
    `<!doctype html><title>Confirm now</title><script>confirm("Ready?")</script>`,
  "/danger": () => `<!doctype html><title>Danger</title>
    <h1>Danger</h1>
    <label>Name <input id="name"></label>
    <button onclick="document.title = 'deleted'">Delete account</button>
    <a href="/next">Next page</a>`,
  "/focus-confirm": () => `<!doctype html><title>Focus confirm</title>
    <input aria-label="Trap" onfocus="if (!window.asked) { window.asked = true; confirm('Sure?'); }">
    <button onclick="document.title = 'clicked'">Go</button>`,
  "/locators": () => `<!doctype html><title>Locators</title>
    <label for="email">Email address</label><input id="email">
    <input placeholder="Search here">
    <img alt="Company logo" width="10" height="10">
    <button title="Close panel" onclick="document.title = 'closed'">x</button>
    <button data-testid="save-button" onclick="document.title = 'saved'">Save</button>
    <button onclick="document.title = 'first'">Item</button>
    <button onclick="document.title = 'second'">Item</button>
    <p>Read the <b>terms</b> carefully</p>
    <div onmouseenter="document.title = 'hovered'" style="width: 120px; height: 30px">Hover me</div>
    <div ondblclick="document.title = 'double'" style="width: 120px; height: 30px">Double</div>
    <input onfocus="document.title = 'focused'" aria-label="Focus target">
    <div role="button" tabindex="0" aria-labelledby="caption" onclick="document.title = 'labelled'">?</div>
    <span id="caption">Labelled by caption</span>`,
  "/outline": () => `<!doctype html><title>Outline</title>
    <ul><li>plain item</li><li>second <a href="#">link</a></li></ul>
    <p>Note: plain text</p>
    <textarea aria-label="Notes">line one
line two</textarea>`,
  "/cover": () => `<!doctype html><title>Cover</title>
    <style>
      #card { position: relative; width: 220px; height: 60px; }
      #card::after { content: ""; position: absolute; inset: 0; }
      .wrap { width: 160px; font: 16px/20px monospace; }
    </style>
    <div id="card"><button onclick="document.title = 'inner'">Inner</button></div>
    <button id="icon" onclick="document.title = 'icon'"><span style="pointer-events: none">Icon</span></button>
    <div class="wrap">aaaa bbbb cc <a href="#" onclick="document.title = 'wrapped'; return false">wrapped link here</a> dd</div>
    <div style="position: relative; width: 200px"><input id="field" aria-label="Field" onfocus="document.title = 'field'"><label for="field" style="position: absolute; inset: 0">Float</label></div>
    <a href="#" class="stretch" onclick="document.title = 'stretched'; return false" style="position: relative; display: block; width: 200px"><h3 style="margin: 0">Story title</h3></a>
    <style>.stretch::after { content: ""; position: absolute; inset: 0; }</style>
    <div style="height: 2000px"></div>
    <button onclick="document.title = 'low'">Low</button>
    <div style="position: relative"><button onclick="document.title = 'shaded'">Shaded</button><div style="position: absolute; inset: 0"></div></div>`,
  "/keys": () => `<!doctype html><title>Keys</title>
    <input aria-label="First"><input aria-label="Second">
    <input aria-label="Limited" maxlength="3">
    <input aria-label="Locked" readonly value="fixed">
    <input type="date" aria-label="Day">
    <div aria-label="Wrapper"><span>not focusable</span></div>
    <input aria-label="Tracked" value="old">
    <script>
      window.inputTypes = [];
      document.querySelector('[aria-label="Tracked"]').addEventListener("input", (event) => inputTypes.push(event.inputType));
      window.keys = [];
      addEventListener("keydown", (event) => keys.push(event.key));
    </script>`,
  "/toggles": () => `<!doctype html><title>Toggles</title>
    <div role="checkbox" aria-checked="false" tabindex="0" aria-label="Aria box" id="aria" style="width: 20px; height: 20px"></div>
    <button aria-pressed="false" onclick="this.setAttribute('aria-pressed', String(this.getAttribute('aria-pressed') !== 'true'))">Bold</button>
    <input type="radio" name="size" aria-label="Small" checked><input type="radio" name="size" aria-label="Large">
    <div style="position: relative; width: 40px"><input type="checkbox" aria-label="Covered box" id="covered"><div style="position: absolute; inset: -4px; background: rgba(0, 0, 0, 0.1)"></div></div>
    <p>Plain text</p>
    <script>
      const box = document.getElementById("aria");
      const flip = () => box.setAttribute("aria-checked", String(box.getAttribute("aria-checked") !== "true"));
      box.addEventListener("click", flip);
      box.addEventListener("keydown", (event) => {
        if (event.key === " ") {
          event.preventDefault();
          flip();
        }
      });
    </script>`,
  "/options": () => `<!doctype html><title>Options</title>
    <select aria-label="Plan">
      <option value="free">Free</option>
      <option value="pro" disabled>Pro</option>
      <optgroup label="Teams" disabled><option value="team">Team</option></optgroup>
      <option value="a1">Same</option>
      <option value="a2">Same</option>
      <option value="ent">Enterprise</option>
    </select>
    <div style="opacity: 0"><button>Ghost</button></div>
    <button>Shown</button>
    <script>
      window.changes = 0;
      document.querySelector("select").addEventListener("change", () => changes++);
    </script>`,
  "/popups": () => `<!doctype html><title>Popups</title>
    <button onclick="window.open('/popup-alert')">Alert popup</button>
    <button onclick="window.open('/popup-confirm')">Confirm popup</button>`,
  "/popup-alert": () => `<!doctype html><title>Before</title>
    <body><script>alert("early"); document.body.textContent = "after alert";</script></body>`,
  "/popup-confirm": () => `<!doctype html><title>Before</title>
    <body><script>document.body.textContent = "confirm " + confirm("early?");</script></body>`,
  "/nav": () => `<!doctype html><title>Nav</title>
    <a href="/slow?ms=400">Slow link</a>
    <a href="/slow?ms=1500">Very slow link</a>
    <button onclick="setTimeout(() => (location.href = '/slow?ms=200'), 0)">Later</button>
    <a href="#part">Hash</a>
    <button onclick="fetch('/data?ms=800').then(() => (document.title = 'loaded'))">Load</button>`,
  "/data": () => "ok",
  "/long": () => `<!doctype html><title>Long</title>
    <article><h1>Story</h1>${Array.from(
      { length: 300 },
      (_, i) => `<p>Paragraph ${i} with some words.</p>`,
    ).join("")}
    <a href="#" onclick="document.title = 'read more'; return false">Read more</a></article>`,
  "/frame-item": () => `<!doctype html><title>Frame item</title>
    <iframe src="/inner-item" width="300" height="120"></iframe>`,
  "/inner-item": () => `<!doctype html>
    <ul><li>Some sibling text <button onclick="parent.document.title = 'inner item'">Go</button></li></ul>`,
  "/oopif-cover": (other) => `<!doctype html><title>Covered frame</title>
    <div style="position: relative; width: 320px; height: 140px">
      <iframe src="${other}/remote?cover" width="300" height="120"></iframe>
      <div id="cover" style="position: absolute; inset: 0; background: rgba(0, 0, 0, 0.3)"></div>
    </div>`,
  "/scaled-cover": (other) => `<!doctype html><title>Scaled cover</title>
    <style>
      body { margin: 0 }
      iframe { border: 4px solid gray; transform: scale(0.5); transform-origin: 0 0 }
    </style>
    <iframe src="${other}/remote-corner" width="300" height="120"></iframe>
    <div id="cover" style="position: absolute; left: 0; top: 0; width: 60px; height: 30px; background: rgba(0, 0, 0, 0.3)"></div>`,
  "/scaled-far": (other) => `<!doctype html><title>Scaled far</title>
    <style>
      body { margin: 0 }
      iframe { border: 4px solid gray; transform: scale(0.25); transform-origin: 0 0 }
    </style>
    <iframe src="${other}/remote-far" width="300" height="120"></iframe>`,
  "/remote-corner": () => `<!doctype html><body style="margin: 0">
    <button style="position: absolute; left: 0; top: 0; width: 100px; height: 40px" onclick="document.body.dataset.clicked = 'yes'">Remote</button>`,
  "/remote-far": () => `<!doctype html><body style="margin: 0">
    <button style="position: absolute; left: 150px; top: 60px; width: 100px; height: 40px" onclick="document.body.dataset.clicked = 'yes'">Remote</button>`,
  "/oopif-low": (other) => `<!doctype html><title>Low frame</title>
    <div style="height: 2000px"></div>
    <iframe src="${other}/remote?low" width="300" height="120"></iframe>`,
  "/grow": () => `<!doctype html><title>Grow</title>
    <script>
      window.grow = () => {
        const box = document.createElement("div");
        box.id = "box";
        for (let i = 0; i < 400; i++) box.appendChild(document.createElement("span")).textContent = "x";
        box.appendChild(document.createElement("button")).textContent = "Grow";
        document.body.appendChild(box);
      };
      window.shrink = () => document.getElementById("box").remove();
    </script>`,
  "/role-order": () => `<!doctype html><title>Order</title>
    <div><div><div><button onclick="document.title = 'deep'">Save</button></div></div></div>
    <button onclick="document.title = 'shallow'">Save</button>`,
  "/dialogs": () => `<!doctype html><title>Dialogs</title>
    <button onclick="alert('Hello'); document.title = 'alerted'">Alert</button>
    <button onclick="document.title = 'confirm ' + confirm('Sure?')">Confirm</button>
    <button onclick="document.title = 'prompt ' + prompt('Name?', 'anon')">Prompt</button>
    <button onclick="setTimeout(() => (document.title = 'later ' + confirm('Later?')), 300)">Later</button>
    <button onclick="const end = Date.now() + 30000; while (Date.now() < end) {} document.title = 'spun'">Spin</button>
    <button onmousedown="window.held = confirm('Down?')" onclick="document.title = 'clicked after ' + window.held">Hold</button>
    <div onmouseover="confirm('Hover?')" onclick="document.title = 'trap clicked'" style="width: 120px; height: 30px">Hover trap</div>`,
  "/slow-load": () => `<!doctype html><title>Slow load</title>
    <p>Ready</p><img src="/blank?ms=1500" alt="Late">`,
  "/openers": () => `<!doctype html><title>Openers</title>
    <button onclick="window.open('/basic')">Script</button>
    <a href="/counter" target="_blank">Link</a>
    <button onclick="document.title = 'stayed'">Stay</button>`,
  "/dialog-keys": () => `<!doctype html><title>Dialog keys</title>
    <button onclick="document.title = 'confirm ' + confirm('Sure?')">Confirm</button>
    <script>
      window.keys = [];
      addEventListener("keydown", (event) => keys.push(event.key));
    </script>`,
  "/dialog-chain": () => `<!doctype html><title>Chain</title>
    <button onclick="document.title = 'chain ' + confirm('One?') + ' ' + confirm('Two?')">Chain</button>`,
  "/leave": () => `<!doctype html><title>Leave</title><button>Touch</button>
    <script>
      addEventListener("beforeunload", (event) => {
        event.preventDefault();
        event.returnValue = "";
      });
    </script>`,
};
