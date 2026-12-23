import {initializeApp,getApp,getApps} from "firebase/app";
import {getAuth,GoogleAuthProvider,signInWithPopup,signInWithRedirect} from "firebase/auth";
const errorBox=()=>document.getElementById("loginError");
function showError(message){
 const box=errorBox();
 if(box){box.textContent=String(message);box.classList.remove("hidden");}
 const status=document.getElementById("firebaseConnectionStatus");
 if(status){status.textContent=String(message);status.classList.remove("hidden");}
}
window.__gpGoogleAuthReady=false;
window.__gpGoogleAuthPromise=Promise.resolve().then(()=>{
 const config={
  apiKey:"AIzaSyAFX7IGzwx215uD2OcBM_5Or0V2jb4TCTo",
  authDomain:"ghostplay-723db.firebaseapp.com",
  projectId:"ghostplay-723db",
  storageBucket:"ghostplay-723db.firebasestorage.app",
  messagingSenderId:"804316953631",
  appId:"1:804316953631:web:9289756ba2a8835692a"
 };
 const app=getApps().length?getApp():initializeApp(config);
 const auth=getAuth(app);
 const provider=new GoogleAuthProvider();
 provider.setCustomParameters({prompt:"select_account"});
 window.__gpGoogleAuthReady=true;
 const status=document.getElementById("firebaseConnectionStatus");
 if(status)status.classList.add("hidden");
 return {auth,provider};
}).catch(error=>{
 window.__gpGoogleAuthReady=false;
 showError("Не удалось запустить Google/Firebase: "+(error?.message||error?.code||"ошибка инициализации"));
 throw error;
});
window.__gpGoogleSignIn=async()=>{
 try{
  const {auth,provider}=await window.__gpGoogleAuthPromise;
  if(/iPhone|iPad|iPod/i.test(navigator.userAgent)){
   await signInWithRedirect(auth,provider);
   return;
  }
  await signInWithPopup(auth,provider);
 }catch(error){
  const messages={
   "auth/unauthorized-domain":"Домен ghostplay.ru не добавлен в разрешённые домены Firebase Authentication.",
   "auth/operation-not-allowed":"В Firebase Console отключён вход через Google.",
   "auth/network-request-failed":"Не удалось связаться с Firebase/Google. Проверь соединение.",
   "auth/popup-blocked":"Браузер заблокировал окно Google. Открой сайт в Safari.",
   "auth/popup-closed-by-user":"Окно Google было закрыто до завершения входа."
  };
  showError(messages[error?.code]||("Ошибка входа Google: "+(error?.code||error?.message||"неизвестная ошибка")));
  throw error;
 }
};
