const $ = id => document.getElementById(id);
let mode = "video";
document.querySelectorAll(".mode").forEach(btn => btn.addEventListener("click", () => {
  mode = btn.dataset.mode;
  document.querySelectorAll(".mode").forEach(x => x.classList.toggle("active", x === btn));
  $("quality-wrap").hidden = mode !== "video";
  $("message").textContent = "";
}));
$("paste").addEventListener("click", async () => {
  try { $("url").value = await navigator.clipboard.readText(); $("message").textContent = "Ссылка вставлена."; }
  catch { $("message").textContent = "Разреши доступ к буферу обмена или вставь ссылку вручную."; }
});
function show(text, error=false){$("message").textContent=text;$("message").classList.toggle("error",error);}
$("download").addEventListener("click", async () => {
  const url = $("url").value.trim();
  if (!url) return show("Сначала вставь ссылку.", true);
  const btn = $("download"); btn.disabled = true; btn.textContent = "Обрабатываем ссылку…"; show("Проверяем ссылку. Это может занять несколько секунд.");
  try {
    const response = await fetch("/api/download", {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({url,mode,quality:$("quality").value})});
    const type = response.headers.get("content-type") || "";
    if (!response.ok || type.includes("application/json")) {
      const data = await response.json().catch(()=>({error:"Не удалось выполнить загрузку."}));
      throw new Error(data.error || "Не удалось выполнить загрузку.");
    }
    const blob = await response.blob();
    const disposition = response.headers.get("content-disposition") || "";
    const match = disposition.match(/filename\*=UTF-8''([^;]+)/i);
    const fallback = mode === "audio" ? "mediabox.mp3" : mode === "image" ? "mediabox-image" : "mediabox.mp4";
    const filename = match ? decodeURIComponent(match[1]) : fallback;
    const a = document.createElement("a"); const objectUrl = URL.createObjectURL(blob);
    a.href = objectUrl; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(objectUrl); show("Готово! Файл отправлен на скачивание.");
  } catch(e) { show(e.message || "Произошла ошибка.", true); }
  finally { btn.disabled = false; btn.innerHTML = "<span>↓</span> Скачать"; }
});
$("url").addEventListener("keydown", e => { if(e.key==="Enter") $("download").click(); });