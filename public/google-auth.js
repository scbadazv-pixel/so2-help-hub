import * as firebaseModules from "/assets/firebase-sdk.js?v=20261223c";
const {
  initializeApp, getApp, getApps, getAuth, GoogleAuthProvider,
  signInWithPopup, signInWithRedirect
}=firebaseModules;
const button=document.getElementById("googleLogin");
const errorBox=document.getElementById("loginError");
const showError=message=>{
  if(errorBox){errorBox.textContent=message;errorBox.classList.remove("hidden");}
};
try{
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
  window.__gpGoogleSignIn=async()=>{
    try{
      await signInWithPopup(auth,provider);
    }catch(error){
      if(error?.code==="auth/popup-blocked"){
        await signInWithRedirect(auth,provider);
        return;
      }
      const messages={
        "auth/unauthorized-domain":"Домен ghostplay.ru не добавлен в разрешённые домены Firebase Authentication.",
        "auth/operation-not-allowed":"В Firebase Console отключён вход через Google.",
        "auth/network-request-failed":"Не удалось связаться с Firebase/Google. Проверь соединение.",
        "auth/popup-closed-by-user":"Окно Google было закрыто до завершения входа.",
        "auth/cancelled-popup-request":"Запрос входа отменён. Нажми кнопку ещё раз."
      };
      showError(messages[error?.code]||("Ошибка Google: "+(error?.code||error?.message||"неизвестная ошибка")));
      throw error;
    }
  };
  window.__gpGoogleAuthReady=true;
}catch(error){
  window.__gpGoogleAuthReady=false;
  showError("Не удалось загрузить модуль Google: "+(error?.message||"ошибка загрузки Firebase SDK"));
  console.error("GhostPlay Google auth bootstrap failed",error);
}