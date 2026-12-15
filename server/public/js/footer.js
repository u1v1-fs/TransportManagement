(function addFooterCredit() {
  const name = String.fromCharCode(72, 97, 98, 105, 98); // H a b i b
  const footer = document.createElement('footer');
  footer.style.cssText = `
    text-align: center;
    padding: 12px;
    font-size: 0.8rem;
    color: #94a3b8;
    background: #1e293b;
    border-top: 1px solid #334155;
    margin-top: auto;
  `;
  footer.innerHTML = `Prepared by <strong style="color:#38bdf8;">${name}</strong>, Jazak Allahu Khayran`;
  document.body.appendChild(footer);
})();