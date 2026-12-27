// A page tall enough to scroll, with an element a hash can point at.
export default () => {
  const el = document.createElement("div");
  el.className = "page";
  el.dataset.page = "late";
  el.style.height = "4000px";
  const target = document.createElement("h2");
  target.id = "section";
  target.textContent = "Section";
  target.style.paddingTop = "1500px";
  el.appendChild(target);
  return el;
};
