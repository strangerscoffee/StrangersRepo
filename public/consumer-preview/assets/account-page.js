import { setupAccount } from './account.js';
import { reorderAccountOrder } from './app.js';

const refreshAccount = setupAccount(document.getElementById('account-page'), reorderAccountOrder);

window.addEventListener('pageshow', event => {
  if (event.persisted) refreshAccount();
});
