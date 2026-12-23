import { listenPublicQueue } from "./firestore-service.js";
import { escapeHtml } from "./utils.js";

const tokenLists = {
  Confirmed: document.getElementById("confirmedTokens"),
  Preparing: document.getElementById("preparingTokens"),
  "Ready to Collect": document.getElementById("readyTokens")
};
const titleNodes = {
  Confirmed: document.getElementById("confirmedTitle"),
  Preparing: document.getElementById("preparingTitle"),
  "Ready to Collect": document.getElementById("readyTitle")
};

function renderQueue(tokens, summary) {
  Object.keys(tokenLists).forEach(status => {
    const items = tokens
      .filter(item => item.status === status)
      .sort((a, b) => String(a.tokenNumber || "").localeCompare(String(b.tokenNumber || ""), undefined, { numeric: true }));
    titleNodes[status].textContent = `${status === "Ready to Collect" ? "Ready to collect" : status} · ${items.length}`;
    tokenLists[status].innerHTML = items.length
      ? items.map(item=>`<div class="token">${escapeHtml(item.tokenNumber)}</div>`).join("")
      : `<p class="queue-empty">No tokens</p>`;
  });
  document.getElementById("servingToken").textContent=summary.currentServingToken||"—";
  const prepEst = Number(summary.estimatedPrepDelay) || 0;
  const pickupEst = Number(summary.estimatedPickupDelay) || 0;
  const pendingCount = Number(summary.pendingCount) || 0;
  const queueLoad = Number(summary.currentQueueLoad) || 0;
  document.getElementById("queueSummary").innerHTML=`Canteen <b>${summary.isOpen===false?"CLOSED":"OPEN"}</b> · Active: ${queueLoad}${pendingCount?` (${pendingCount} pending)`:""} · Est. prep: ${prepEst} min · Est. pickup wait: ${pickupEst} min`;
}

document.getElementById("clock").textContent=new Intl.DateTimeFormat("en-IN",{hour:"2-digit",minute:"2-digit"}).format(new Date());
setInterval(()=>document.getElementById("clock").textContent=new Intl.DateTimeFormat("en-IN",{hour:"2-digit",minute:"2-digit"}).format(new Date()),1000);
listenPublicQueue((records,summary)=>renderQueue(
  records.filter(item=>["Confirmed","Preparing","Ready to Collect"].includes(item.status)),
  summary
),error=>{
  document.getElementById("queueSummary").textContent=`Live queue unavailable: ${error.message}`;
});
