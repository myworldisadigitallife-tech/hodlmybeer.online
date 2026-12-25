const tradingUiBase = new URL("./", window.location.href).pathname;
window.TRADING_API_BASE = "/trading/api/";
window.TRADING_LANDING_URL = tradingUiBase + "index.html";
window.TRADING_LOGIN_URL = tradingUiBase + "login.html";
window.TRADING_REGISTER_URL = tradingUiBase + "register.html";
window.TRADING_LOGIN_ENDPOINT = "/trading/login/";
window.TRADING_REGISTER_ENDPOINT = "/trading/register/";
window.TRADING_DASHBOARD_URL = "/trading/dashboard/";
window.TRADING_ADMIN_USERS_URL = "/trading/admin/users/";
window.TRADING_CREDENTIALS =
    new URL(window.TRADING_API_BASE, window.location.href).origin === window.location.origin
        ? "same-origin"
        : "include";
