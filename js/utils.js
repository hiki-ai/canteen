export const demoImage = "https://images.unsplash.com/photo-1547592180-85f173990554?auto=format&fit=crop&w=900&q=85";

export function imageUrl(url) {
  return /^https:\/\/.+/i.test(url || "") ? url : demoImage;
}

export function rupees(value) {
  return `₹${Number(value).toFixed(0)}`;
}

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#039;"
  })[char]);
}

export function toast(message, type = "success") {
  const region = document.getElementById("toastRegion");
  const node = document.createElement("div");
  node.className = `toast ${type === "error" ? "error" : ""}`;
  node.textContent = message;
  region.appendChild(node);
  setTimeout(() => node.remove(), 3000);
}

export function fallbackImage(img) {
  img.onerror = null;
  img.src = demoImage;
}
