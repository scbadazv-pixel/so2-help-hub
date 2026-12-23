window.__gpSetFirebaseStatus=function(message){
 const status=document.getElementById("firebaseConnectionStatus");
 if(status){status.textContent=String(message||"");status.classList.toggle("hidden",!message)}
};
window.__gpShowBootFailure=function(reason){
 const login=document.getElementById("loginScreen");
 if(login)login.classList.remove("hidden");
 window.__gpSetFirebaseStatus("Подключение временно задерживается. Повторяем попытку… "+String(reason||"").slice(0,140));
};
window.addEventListener("error",function(e){
 // Ignore failed images and other resource loads: they must not replace the game-icon loader.
 if(e.target&&e.target!==window)return;
 if(!document.getElementById("bootLoader")?.classList.contains("hidden")){
  window.__gpShowBootFailure(e.message||("Ошибка запуска: "+(e.filename||"скрипт")));
 }
},true);
window.addEventListener("unhandledrejection",function(e){
 if(!document.getElementById("bootLoader")?.classList.contains("hidden")){
  const r=e.reason;window.__gpShowBootFailure(r?.message||r?.code||String(r||"Ошибка Promise"));
 }
});
window.__gpBootWatchdog=setTimeout(()=>{
 const loader=document.getElementById("bootLoader"),login=document.getElementById("loginScreen");
 if(!loader||loader.classList.contains("hidden"))return;
 loader.classList.add("hidden");
 if(login)login.classList.remove("hidden");
 window.__gpSetFirebaseStatus("Подключаем авторизацию… Если соединение с CDN временно недоступно, GhostPlay продолжит повторные попытки автоматически.");
},12000);

 // Direct inline handler survives DOM replacement and runs at the button itself.
 window.__gpHandleGoogleClick=function(event){
  if(event){event.preventDefault();event.stopPropagation();}
  const googleButton=document.getElementById("googleLogin");
  if(!googleButton||googleButton.dataset.busy==="1")return false;
  const original=googleButton.dataset.originalText||"Продолжить через Google";
  googleButton.dataset.originalText=original;
  googleButton.dataset.busy="1";
  googleButton.disabled=true;
  googleButton.textContent="Подключаем Google…";
  const error=document.getElementById("loginError");
  if(error)error.classList.add("hidden");
  if(typeof window.__gpGoogleSignIn!=="function"){
   googleButton.disabled=false;googleButton.dataset.busy="0";googleButton.textContent=original;
   if(error){error.textContent="Модуль авторизации Firebase не запустился. Обнови страницу и попробуй ещё раз.";error.classList.remove("hidden")}
   return false;
  }
  let operation;try{operation=window.__gpGoogleSignIn()}catch(e){operation=Promise.reject(e)}
  Promise.resolve(operation).catch(function(e){
   if(error){error.textContent="Ошибка входа Google: "+(e?.code||e?.message||"неизвестная ошибка");error.classList.remove("hidden")}
  }).finally(function(){
   googleButton.disabled=false;googleButton.dataset.busy="0";googleButton.textContent=original;
  });
  return false;
 };
 // Capture at document level so the button still works if another script replaces it.
 document.addEventListener("click",function(event){
  const target=event.target;
  const button=target&&target.closest?target.closest("#googleLogin"):null;
  if(button)window.__gpHandleGoogleClick(event);
 },true);
 const googleButton=document.getElementById("googleLogin");
 if(googleButton)googleButton.type="button";

// Keep the login controls responsive even while the Firebase SDK is loading.
document.querySelectorAll("[data-auth-tab]").forEach(function(button){
 button.addEventListener("click",function(){
  const tab=button.dataset.authTab;
  document.getElementById("authLoginPanel")?.classList.toggle("hidden",tab!=="login");
  document.getElementById("authRegisterPanel")?.classList.toggle("hidden",tab!=="register");
  document.querySelectorAll(".auth-tab").forEach(function(item){item.classList.toggle("active",item.dataset.authTab===tab)});
  document.getElementById("loginError")?.classList.add("hidden");
 });
});
document.querySelectorAll("[data-toggle-password]").forEach(function(button){
 button.addEventListener("click",function(){
  const field=document.getElementById(button.dataset.togglePassword);
  if(!field)return;
  field.type=field.type==="password"?"text":"password";
  button.textContent=field.type==="password"?"◉":"◎";
 });
});
const telegramError=new URLSearchParams(location.search).get("telegram_error");
if(telegramError){
 const box=document.getElementById("loginError");
 if(box){box.textContent="Не удалось войти через Telegram: "+telegramError;box.classList.remove("hidden")}
}
const telegramLogin=document.getElementById("telegramLogin");
if(telegramLogin)telegramLogin.addEventListener("click",function(){const mode=document.getElementById("authRegisterPanel")?.classList.contains("hidden")?"login":"register";location.href="/auth/telegram/start?mode="+mode});
// Render game artwork before the authentication SDK can delay the app module.
(function(){
 const games=[["standoff2","Standoff 2","/assets/game-icons/standoff2.webp"],["oxide","Oxide: Survival Island","/assets/game-icons/oxide.webp"],["brawlstars","Brawl Stars","/assets/game-icons/brawl-stars.webp"],["metro_royale","PUBG Mobile: Metro Royale","/assets/game-icons/pubg-metro-royale.webp"]];
 const art=g=>'<span class="game-art"><img src="'+g[2]+'" alt="'+g[1]+'" loading="eager" decoding="async" onerror="this.style.display=\'none\';this.parentElement.classList.add(\'image-missing\')"><span class="game-image-fallback" aria-hidden="true">'+g[1].slice(0,1)+'</span></span>';
 const boot=document.getElementById("bootGameIcons");
 if(boot)boot.innerHTML=games.map(g=>'<div class="boot-game-icon" title="'+g[1]+'">'+art(g)+'</div>').join("");
 const home=document.getElementById("homeGames");
 if(home&&!home.children.length)home.innerHTML=games.map(g=>'<button class="game" type="button" data-game="'+g[0]+'">'+art(g)+'<strong>'+g[1]+'</strong></button>').join("");
})();
