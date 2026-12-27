(() => {
  let timer = null;
  const input = document.getElementById('input-accusa');
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => JudgementSocket.emit('accusa:bozza', { text: input.value.trim() }), 2500);
  });
  document.getElementById('btn-submit-accusa').addEventListener('click', () => clearTimeout(timer));
})();
