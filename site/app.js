import { menu } from "./linden-menu.js";
import { createSession, euros } from "./board.js";

const askBox = document.querySelector("#ask");
const notesBox = document.querySelector("#notes");
const boardList = document.querySelector("#board");
const gapsMount = document.querySelector("#gaps");
const previewMount = document.querySelector("#preview");
const slipMount = document.querySelector("#slip");
const flash = document.querySelector("#flash");
const minute = document.querySelector("#minute");
const sessionId = document.querySelector("#session-id");

let session = createSession(menu);
askBox.value = menu.sampleAsk;
session.ask(menu.sampleAsk);

document.querySelector("#shop-flags").textContent =
  ` · ${menu.shop.timezone} · ${menu.shop.currency} · demo=${menu.shop.demo} · live=${menu.shop.live}`;
document.querySelector("#rules").textContent = menu.rules.text;

function say(text) {
  flash.textContent = text;
}

function recentCount(at) {
  return session.state.orders.filter((order) => at - order.at < 60_000).length;
}

function renderBoard() {
  boardList.replaceChildren();
  for (const item of session.state.products) {
    const line = document.createElement("li");
    const name = document.createElement("span");
    name.className = "item-name";
    name.textContent = item.name;
    const price = document.createElement("span");
    price.className = "item-price";
    price.textContent = euros(item.priceCents);
    line.append(name, price);
    if (item.detail) {
      const detail = document.createElement("span");
      detail.className = "item-detail";
      detail.textContent = item.detail;
      line.append(detail);
    }
    boardList.append(line);
  }
}

function renderGaps() {
  gapsMount.replaceChildren();
  const open = session.state.gaps.filter((gap) => gap.status === "open");
  if (!session.state.ask) return;
  if (open.length === 0) {
    const done = document.createElement("p");
    done.textContent = "Every line of this ask is on the board, or you accepted the tea that is already priced there.";
    gapsMount.append(done);
  }
  for (const gap of open) {
    const block = document.createElement("article");
    block.className = "gap";
    const title = document.createElement("p");
    title.textContent = `${gap.clause} is not on the board.`;
    block.append(title);
    if (gap.alternative && !session.state.ask.useAlternatives) {
      const offer = document.createElement("button");
      offer.type = "button";
      offer.textContent = `Offer ${gap.alternative.name} (${euros(gap.alternative.priceCents)} on the board)`;
      offer.addEventListener("click", () => {
        session.setAlternative(true);
        say(`${gap.alternative.name} stands in for the drink. Its price is the board price.`);
        render();
      });
      block.append(offer);
    }
    const add = document.createElement("button");
    add.type = "button";
    add.textContent = "Add as owner, using the price in src/lib/boards.ts";
    add.addEventListener("click", () => {
      const result = session.addFromGap(gap.id);
      say(result.ok ? `${result.name} is on the board at ${euros(result.priceCents)}.` : result.reason);
      render();
    });
    block.append(add);
    gapsMount.append(block);
  }
  if (session.state.ask.useAlternatives) {
    const note = document.createElement("p");
    note.textContent = "The drink that is not on the board will be Pot of tea, at the Pot of tea price.";
    gapsMount.append(note);
  }
}

function renderPreview() {
  previewMount.replaceChildren();
  const ask = session.state.ask;
  if (!ask) return;
  const list = document.createElement("ul");
  list.className = "preview";
  for (const line of ask.resolved.lines) {
    const row = document.createElement("li");
    row.textContent = `${line.qty} × ${line.name} · ${euros(line.unitCents)}`;
    list.append(row);
  }
  for (const issue of ask.resolved.issues) {
    const row = document.createElement("li");
    row.textContent = `${issue.clause} is still open.`;
    list.append(row);
  }
  for (const note of ask.resolved.notes) {
    const row = document.createElement("li");
    row.textContent = note;
    list.append(row);
  }
  previewMount.append(list);
}

function renderSlip() {
  slipMount.replaceChildren();
  for (const order of session.state.orders) {
    const card = document.createElement("article");
    card.className = "slip";
    const heading = document.createElement("h3");
    heading.textContent = order.id;
    card.append(heading);
    const list = document.createElement("ul");
    for (const line of order.lines) {
      const row = document.createElement("li");
      row.textContent = `${line.qty} × ${line.name} · ${euros(line.unitCents)}`;
      list.append(row);
    }
    card.append(list);
    const total = document.createElement("p");
    total.textContent = `Total ${euros(order.totalCents)}`;
    card.append(total);
    if (order.capture) {
      const label = document.createElement("p");
      label.className = "replay";
      label.textContent = order.capture.text;
      card.append(label);
    } else {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "Capture";
      button.addEventListener("click", () => {
        const result = session.capture(order.id);
        say(result.ok ? result.order.capture.text : result.reason);
        render();
      });
      card.append(button);
    }
    slipMount.append(card);
  }
}

function render() {
  sessionId.textContent = session.state.id;
  minute.textContent = `Orders on this board in the last minute: ${recentCount(Date.now())} of ${menu.rules.maxPerMinute}. Refresh clears the count.`;
  renderBoard();
  renderGaps();
  renderPreview();
  renderSlip();
}

document.querySelector("#do-ask").addEventListener("click", () => {
  session.ask(askBox.value);
  say("Asked on this board only.");
  render();
});

document.querySelector("#new-board").addEventListener("click", () => {
  session = createSession(menu);
  askBox.value = menu.sampleAsk;
  notesBox.value = "";
  session.ask(menu.sampleAsk);
  say("New board. The previous one is gone.");
  render();
});

document.querySelector("#place").addEventListener("click", () => {
  const result = session.placeOrder(notesBox.value);
  say(result.ok ? `${result.order.id} is on this board. It has not left the browser.` : result.reason);
  render();
});

render();
