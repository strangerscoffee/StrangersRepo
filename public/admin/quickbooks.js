// Native Admin sheets. Credentials stay on the server; drafts stay in this window only.
window.WholesaleQuickBooks = function ({api,html,raw,svg,show,title,footer,field,busy,closeSheet,reload,toast,workflows}) {
  const root="/api/admin/wholesale/quickbooks", $=selector=>document.querySelector(selector), clone=value=>JSON.parse(JSON.stringify(value));
  const modeName=mode=>mode==="production"?"Live":"Sandbox";
  const money=value=>new Intl.NumberFormat("en-GB",{style:"currency",currency:"GBP"}).format(value/100);
  const stamp=value=>value?new Intl.DateTimeFormat("en-GB",{dateStyle:"medium",timeStyle:"short",timeZone:"Europe/London"}).format(new Date(value)):"Not checked yet";
  const day=value=>value?new Intl.DateTimeFormat("en-GB",{dateStyle:"medium",timeZone:"Europe/London"}).format(new Date(value+"T12:00:00Z")):"As agreed";
  const path=(suffix,mode,query="")=>root+suffix+"?environment="+mode+(query?"&"+query:"");
  const hubReturn=hash=>typeof hash==="string" && /^#payment-hub(?:[/?]|$)/.test(hash) ? hash : null;
  const done=()=>{
    closeSheet();
    const target=location.hash==="#settings/quickbooks" && hubReturn(window.history.state?.quickBooksHubReturn);
    if (!target) return reload();
    if (window.history.state?.quickBooksHubBack) window.history.back();
    else location.replace(target);
  };
  const processQueued=async(scope,row)=>{if(["queued","uncertain"].includes(row.state))await api("POST",path("/exports/"+row.id+"/process",scope),{}).catch(()=>notify("Export saved. Scheduled processing will continue if this request cannot finish."));};
  // Keep confirmations in the current native window, away from its action buttons.
  function notify(message){
    const foot=$("#sheet .wi-foot");if(!foot){toast(message);return;}
    let notice=foot.querySelector(".qb-notice");if(!notice){notice=document.createElement("p");notice.className="hint qb-notice";notice.setAttribute("role","status");foot.prepend(notice);}
    notice.textContent=message;
  }
  const params=new URLSearchParams(location.search);
  let callbackScope=params.get("quickbooks")==="review"?(params.get("qbEnvironment")==="production"?"production":"sandbox"):null;
  const returnKey="sc-quickbooks-return";
  if(callbackScope) {
    try {
      const saved=sessionStorage.getItem(returnKey);
      const target=saved==="invoices" ? "#payment-hub" : hubReturn(saved);
      if(target) window.history.replaceState({...window.history.state,quickBooksHubReturn:target},"");
      sessionStorage.removeItem(returnKey);
    } catch { /* The connection can still be reviewed when tab storage is unavailable. */ }
  }
  let cancelled=params.get("quickbooksError")==="cancelled";
  const label={disconnected:"Not connected",pending:"Review company",connected:"Connected","needs-reconnect":"Reconnect required"};
  const states={queued:"Queued",sending:"Sending",uncertain:"Checking confirmation",linked:"Linked",paused:"Paused",review:"Review required"};
  const refreshIcon=()=>raw('<svg class="i qb-refresh" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5M6.1 7a7 7 0 0 1 11.6-1L20 9M4 15l2.3 3A7 7 0 0 0 17.9 17"/></svg>');
  const refreshButton=(action,label)=>html`<button class="btn soft qb-icon" type="button" data-sheet="${action}" aria-label="${label}" title="${label}">${refreshIcon()}</button>`;
  const companyDetails=state=>{
    const company=state.connection;
    if(!company.name)return "";
    const rows=[["Company",company.name],["Company ID",company.realmId],["Country / currency",company.country+" · "+company.currency]];
    if(company.vatNumber)rows.push(["VAT registration",company.vatNumber]);
    return html`<dl class="iw-pairs qb-meta">${rows.map(([name,value])=>html`<div><dt>${name}</dt><dd>${value}</dd></div>`)}</dl>`;
  };
  async function open(back=done,scope=null,operations=false){
    const route=location.href;
    scope=scope||callbackScope;callbackScope=null;
    let state=await api("GET",path("/status",scope||"sandbox"));
    scope=scope||state.activeEnvironment;
    if(scope!==state.environment)state=await api("GET",path("/status",scope));
    if(location.href!==route)return;
    const connection=state.connection;
    const reopen=(mode=scope)=>open(back,mode,operations);
    const form=show(html`<form id="qbConnectionForm" class="wi-sheet wi-wide qb-connection">${title("QuickBooks Online",modeName(state.activeEnvironment)+" active for new exports")}
      <div class="wi-body">${operations?"":html`<section class="wi-section qb-environment"><div class="qb-modes seg" role="group" aria-label="Accounting environment">${["sandbox","production"].map(mode=>html`<button class="btn" type="button" data-sheet="qb-mode" data-mode="${mode}" aria-pressed="${String(mode===state.activeEnvironment)}">${modeName(mode)}${mode===state.activeEnvironment?svg("ok"):""}</button>`)}</div><p class="hint">The active company receives new exports. Existing Live invoices keep receiving payment updates.</p></section>`}
      <div class="wi-settings-grid wi-editor-grid"><section class="wi-section wi-form-section"><div class="wi-section-heading"><h3>${modeName(scope)} connection</h3><span class="pill ${connection.status==="connected"?"ok":"warn"}">${label[connection.status]||"Not connected"}</span></div>
      ${scope!==state.activeEnvironment?html`<div class="wi-draft-banner"><strong>${modeName(scope)} setup</strong><span>${modeName(state.activeEnvironment)} remains active. Reviewing this connection does not switch environments.</span></div>`:""}${companyDetails(state)}
      ${operations?"":html`${!state.configured?html`<p>Add your ${modeName(scope)} app credentials to connect QuickBooks.</p><a class="btn soft" href="https://github.com/strangerscoffee/StrangersRepo/blob/main/docs/quickbooks-integration.md" target="_blank" rel="noopener">Setup guide ${svg("out")}</a>`:
        connection.status==="pending"?html`${field("Company VAT registration",html`<input id="qbVatNumber" maxlength="40" required autocomplete="off">`)}<label class="wi-check"><input id="qbConfirmCompany" type="checkbox" required><span>I’ve checked this is the intended UK ${modeName(scope)} company and its VAT registration.</span></label>`:
        connection.status==="connected"?html`<div class="group qb-link-group">${[["customer","Customers"],["item","Sales items"],["taxcode","Sales VAT codes"],["term","Payment terms"]].map(([kind,name])=>html`<button class="item" type="button" data-sheet="qb-browse" data-kind="${kind}"><span class="tx"><b>${name}</b></span><span class="chev">${svg("chev")}</span></button>`)}</div><button class="btn soft" type="button" data-sheet="qb-map-invoice">Review invoice mappings</button>`:
        html`<button class="btn" type="button" data-sheet="qb-connect">Connect QuickBooks ${modeName(scope)}</button>`}
      <div class="wi-quick-actions"><button class="btn soft" type="button" data-sheet="qb-app-settings">App credentials and setup</button>
      ${connection.status!=="disconnected"?html`<button class="btn bad" type="button" data-sheet="qb-disconnect">Disconnect ${modeName(scope)}</button>`:""}</div>`}</section>
      <section class="wi-section wi-form-section"><div class="wi-section-heading"><h3>Accounting activity</h3>${refreshButton("qb-refresh-status","Refresh accounting status")}</div>
      <dl class="iw-pairs qb-meta"><div><dt>Pending exports</dt><dd>${state.health.exports.pending}</dd></div><div><dt>Exports to review</dt><dd>${state.health.exports.review}</dd></div><div><dt>Payment updates queued</dt><dd>${state.health.events.pending}</dd></div></dl>
      <p class="hint">Last payment reconciliation: ${stamp(state.health.sync?.updated_at)}${state.health.sync?.last_error?" · "+state.health.sync.last_error:""}</p>
      ${operations&&state.health.ownership?.length?html`<details><summary>Matched invoices awaiting customer verification</summary>
        <p class="hint">These balances are withheld. Check the invoice’s customer in QuickBooks and its wholesale account link, then check payment updates again.</p>
        <ul>${state.health.ownership.slice(0,5).map(x=>html`<li><strong>${x.invoiceNumber||"Invoice"}</strong> · ${x.orderId} · ${x.reason==="changed"?"Customer changed in QuickBooks":x.reason==="ambiguous"?"Conflicting account links":"Customer link unverified"}</li>`)}</ul>
        ${state.health.ownership.length>5?html`<p class="hint">Showing the five most recently checked.</p>`:""}</details>`:""}
      ${operations?html`<div class="wi-quick-actions"><button class="btn soft" type="button" data-sheet="qb-history">Export history</button>
      ${connection.status==="connected"?html`<button class="btn soft" type="button" data-sheet="qb-payments">${refreshIcon()}Check payment updates</button>`:""}</div>
      <button class="btn soft" type="button" data-sheet="qb-customer-history">Live customer history ${svg("chev")}</button>`:html`<a class="btn soft" href="#payment-hub/reconciliation?tool=quickbooks">Open accounting activity in Payment Hub</a>`}
      <div class="wi-quick-actions">${operations?"":html`<button class="btn soft" type="button" data-sheet="qb-readiness">${state.live.ready?"Review Live readiness":"Set up Live"}</button>`}
      <button class="btn soft" type="button" data-sheet="qb-scope">View ${modeName(scope==="sandbox"?"production":"sandbox")} connection</button></div>
      </section></div></div>
      ${footer(!operations&&state.configured&&connection.status==="pending"?"Confirm company":null,"Done")}</form>`,async(action,element,current)=>{
      if(action==="qb-disconnect"){disconnect(state,back,scope);return;}
      if(action==="qb-mode"){if(element.dataset.mode!==state.activeEnvironment)await busy(current,()=>selectMode(element.dataset.mode,back,scope));return;}
      await busy(current,async()=>{
        if(action==="qb-app-settings")await appSettings(scope,()=>open(back,scope));
        if(action==="qb-browse")await references(scope,element.dataset.kind,()=>open(back,scope));
        if(action==="qb-history")await history(scope,()=>reopen());
        if(action==="qb-customer-history"){
          const history = await customerHistory();
          await history.open(()=>reopen());
        }
        if(action==="qb-map-invoice")await invoicePicker(scope,()=>open(back,scope));
        if(action==="qb-readiness")await liveReview(()=>open(back,scope));
        if(action==="qb-scope")await reopen(scope==="sandbox"?"production":"sandbox");
        if(action==="qb-refresh-status")await reopen();
        if(action==="qb-payments"){await api("POST",path("/refresh-payments",scope),{});await reopen();notify("Payment reconciliation queued.");}
        if(action==="submit"){
          if(!current.querySelector("#qbConfirmCompany").checked)throw new Error("Check the company before confirming.");
          await api("POST",path("/confirm",scope),{ifVersion:connection.version,vatNumber:current.querySelector("#qbVatNumber").value.trim(),confirmed:true});await open(back,scope);notify("QuickBooks "+modeName(scope)+" confirmed.");
        }
        if(action==="qb-connect"){
          const result=await api("POST",path("/connect",scope),{}),url=new URL(result.authorizeUrl),local=["127.0.0.1","localhost"].includes(location.hostname);
          if(!((url.protocol==="https:"&&url.hostname==="appcenter.intuit.com")||(local&&url.protocol==="http:"&&url.hostname==="127.0.0.1")))throw new Error("QuickBooks returned an unexpected sign-in address.");
          try {
            const target=hubReturn(window.history.state?.quickBooksHubReturn) || hubReturn(location.hash);
            if(target) sessionStorage.setItem(returnKey,target);
            else sessionStorage.removeItem(returnKey);
          } catch { /* The callback will use the QuickBooks settings page. */ }
          location.assign(url.href);
        }
      });
    },back);
    if(cancelled){cancelled=false;notify("QuickBooks sign-in was cancelled. Your active environment has not changed.");}
    return form;
  }
  async function appSettings(scope,back){
    const state=await api("GET",path("/app-settings",scope)),locked=state.connectionStatus!=="disconnected";
    const form=show(html`<form id="qbAppSettingsForm" class="wi-sheet wi-wide" autocomplete="off">${title(modeName(scope)+" app settings","Client credentials and QuickBooks notifications")}
      <div class="wi-body"><div class="wi-settings-grid wi-editor-grid"><section class="wi-section wi-form-section"><h3>Intuit app credentials</h3>
      ${!state.keyReady?html`<div class="wi-draft-banner"><strong>One-time hosting setup needed</strong><span>Add QUICKBOOKS_TOKEN_KEY as a Cloudflare Worker secret to protect your stored credentials. Keep this independent encryption key outside the database.</span></div>`:""}
      ${!state.readable?html`<p class="err">Saved settings cannot be opened. Check the hosting encryption key or disconnect this environment and enter replacement credentials.</p>`:""}
      <p class="hint">Use the ${scope==="production"?"Production":"Development"} keys from your Intuit app. Saving these settings does not connect a company or switch environments.</p>
      ${locked?html`<p class="hint">Disconnect ${modeName(scope)} in the connection window before replacing its client ID or secret. You can update the webhook verifier while connected.</p>`:""}
      ${field("Client ID",html`<input id="qbAppClientId" value="${state.clientId}" maxlength="256" autocomplete="off" autocapitalize="none" spellcheck="false" required ${locked?raw("readonly"):""}>`)}
      ${field("Client secret",html`<input id="qbAppClientSecret" type="password" maxlength="2048" autocomplete="off" spellcheck="false" placeholder="${state.clientSecretConfigured?"Saved · leave blank to keep":"Enter client secret"}" ${locked?raw("disabled"):!state.clientSecretConfigured?raw("required"):""}>`)}
      <p class="hint">${state.clientSecretConfigured?"A client secret is configured. Saved secrets are never displayed.":"No client secret is configured yet."}</p>
      ${field("Webhook verifier token (optional)",html`<input id="qbAppWebhookToken" type="password" maxlength="2048" autocomplete="off" spellcheck="false" placeholder="${state.webhookConfigured?"Saved · leave blank to keep":"Enter verifier token from Intuit"}">`)}
      <p class="hint">${state.webhookConfigured?"A verifier token is configured.":scope==="production"?"Scheduled payment and history checks run when enabled.":"Scheduled payment checks remain available."}</p>
      <label class="wi-check"><input id="qbAppClearWebhook" type="checkbox"><span>Disable signed notifications for ${modeName(scope)}.</span></label>
      </section><section class="wi-section wi-form-section"><h3>Copy into Intuit</h3><p class="hint">Register these addresses in the ${scope==="production"?"Production":"Development"} settings of your Intuit app.</p>
      ${field("OAuth redirect URI",html`<textarea class="qb-copy-address" id="qbAppCallback" rows="2" readonly>${state.callbackUrl}</textarea>`)}<button class="btn soft sm" type="button" data-sheet="qb-copy-setup" data-key="qbAppCallback">${svg("copy")}Copy redirect URI</button>
      ${field("Webhook endpoint",html`<textarea class="qb-copy-address" id="qbAppWebhookUrl" rows="2" readonly>${state.webhookUrl}</textarea>`)}<button class="btn soft sm" type="button" data-sheet="qb-copy-setup" data-key="qbAppWebhookUrl">${svg("copy")}Copy webhook endpoint</button>
      <p class="hint">${scope==="production"?"In Intuit’s Production settings, subscribe to Customer, Invoice, SalesReceipt, CreditMemo, RefundReceipt and Payment.":"In Intuit’s Development settings, subscribe to Invoice and Payment."} Paste Intuit’s verifier token in the field alongside. Company ID is supplied when you sign in to QuickBooks; VAT, sales items and terms are reviewed after connecting.</p>
      <a class="btn soft" href="https://developer.intuit.com/app/developer/dashboard" target="_blank" rel="noopener">Open Intuit developer dashboard ${svg("out")}</a>
      ${state.hasOverrides?html`<button class="btn soft" type="button" data-sheet="qb-reset-app">Remove saved app settings</button>`:""}</section></div>
      <label class="wi-check"><input id="qbAppReview" type="checkbox" required ${!state.keyReady?raw("disabled"):""}><span>I’ve checked these credentials belong to the ${modeName(scope)} app.</span></label></div>${footer(state.keyReady?"Save app settings":null,"Back")}</form>`,async(action,element,current)=>{
      if(action==="qb-reset-app"){resetAppSettings(scope,state,back);return;}
      await busy(current,async()=>{
        if(action==="qb-copy-setup"){
          const input=current.querySelector("#"+element.dataset.key);try{await navigator.clipboard.writeText(input.value);notify("Address copied.");}catch{input.disabled=false;input.focus();input.select();notify("Select and copy this address.");}
        }
        if(action==="submit"){
          if(!current.querySelector("#qbAppReview").checked)throw new Error("Check the app and environment before saving.");
          const secret=current.querySelector("#qbAppClientSecret"),webhook=current.querySelector("#qbAppWebhookToken"),clear=current.querySelector("#qbAppClearWebhook").checked;
          if(clear&&webhook.value.trim())throw new Error("Choose either a verifier token or Disable notifications.");
          await api("PUT",path("/app-settings",scope),{ifVersion:state.version,connectionVersion:state.connectionVersion,reviewed:true,clientId:current.querySelector("#qbAppClientId").value.trim(),...(secret.value?{clientSecret:secret.value}:{}),...(webhook.value?{webhookToken:webhook.value}:{}),...(clear?{clearWebhook:true}:{})});
          secret.value="";webhook.value="";await back();notify(modeName(scope)+" app settings saved.");
        }
      });
    },back);
    return form;
  }
  function resetAppSettings(scope,state,back){
    show(html`<form id="qbResetAppForm" class="wi-sheet wi-choice">${title("Remove saved "+modeName(scope)+" app settings")}<div class="wi-body wi-section"><p>Remove the app credentials and verifier token saved in Admin? If hosting credentials exist, those will be used instead. Existing invoices and export history are kept. Disconnect this environment first if its client credentials will change.</p><label class="wi-check"><input id="qbResetAppReview" type="checkbox" required><span>I’ve checked the effect on this environment.</span></label></div>${footer("Remove saved settings","Keep settings")}</form>`,async(action,element,current)=>{
      if(action==="submit")await busy(current,async()=>{if(!current.querySelector("#qbResetAppReview").checked)throw new Error("Review the app settings first.");await api("PUT",path("/app-settings",scope),{ifVersion:state.version,connectionVersion:state.connectionVersion,reviewed:true,reset:true});await appSettings(scope,back);notify("Saved app settings removed.");});
    },()=>appSettings(scope,back));
  }
  function disconnect(state,back,scope){
    show(html`<form id="qbDisconnectForm" class="wi-sheet wi-choice">${title("Disconnect QuickBooks "+modeName(scope))}<div class="wi-body wi-section"><p>Remove this site's access to ${state.connection.name||"this company"}? Saved exports keep their original company and can be checked again after reconnecting it.</p></div>${footer("Disconnect","Keep connected")}</form>`,async(action,element,form)=>{
      if(action==="submit")await busy(form,async()=>{const result=await api("POST",path("/disconnect",scope),{ifVersion:state.connection.version});notify(result.revoked?"QuickBooks disconnected.":"Disconnected locally. Check the app's access in Intuit if needed.");await open(back,scope);});
    },()=>open(back,scope));
  }
  async function selectMode(scope,back,viewScope){
    const state=await api("GET",path("/status",scope));
    if(scope==="production"&&!state.live.ready){await liveReview(()=>open(back,viewScope));return;}
    show(html`<form id="qbModeForm" class="wi-sheet wi-choice">${title("Switch to "+modeName(scope))}<div class="wi-body wi-section">${companyDetails(state)}<p>${scope==="production"?"New exports will create invoices in your Live QuickBooks company.":"New exports will use the test company. Existing Live invoices will continue receiving payment updates."}</p><label class="wi-check"><input id="qbSwitchReview" type="checkbox" required><span>I’ve checked the destination for new invoice exports.</span></label></div>${footer("Use "+modeName(scope),"Keep "+modeName(state.activeEnvironment))}</form>`,async(action,element,form)=>{
      if(action==="submit")await busy(form,async()=>{if(!form.querySelector("#qbSwitchReview").checked)throw new Error("Check the export destination first.");await api("PUT",path("/mode",scope),{environment:scope,ifVersion:state.modeVersion,reviewed:true});await open(back,scope);notify("QuickBooks "+modeName(scope)+" is active for new exports.");});
    },()=>open(back,viewScope));
  }
  async function liveReview(back){
    const state=await api("GET",path("/status","production")),ready=state.live,complete=ready.checks.every(check=>check.ok);
    const checks={company:"This is the correct Live UK company and supplier VAT registration.",vat:"I’ve checked the actual Sandbox invoices, VAT treatments and delivery charges we use.",rounding:"Invoice numbers, dates, terms and pence rounding match the issued invoices.",payments:"Partial and full payments were recorded in Sandbox and checked here.",fees:"Our Intuit app has Production access and we’ve reviewed the applicable subscription and app requirements."};
    show(html`<form id="qbLiveReview" class="wi-sheet wi-wide">${title("Live readiness",ready.ready?"Approved for reviewed exports":"Complete testing before switching")}
      <div class="wi-body"><div class="wi-settings-grid"><section class="wi-section">${companyDetails(state)}<div class="group">${ready.checks.map(check=>html`<div class="item"><span class="ic ${check.ok?"ok":"warn"}">${svg(check.ok?"ok":"clock")}</span><span class="tx"><b>${check.label}</b></span><span class="pill ${check.ok?"ok":"warn"}">${check.ok?"Done":"Needed"}</span></div>`)}</div>
      <button class="btn soft" type="button" data-sheet="qb-live-setup">Open Live connection and mappings</button><p class="hint">Live exports also require a successful Sandbox test for each invoice’s price basis, VAT treatment and delivery profile. New treatments stay blocked until tested.</p></section>
      <section class="wi-section"><h3>Final review</h3>${ready.ready?html`<p>Approved ${stamp(ready.approvedAt)}. Changing the company, VAT or financial mappings requires another review.</p><button class="btn" type="button" data-sheet="qb-activate-live">Use Live for new exports</button>`:html`${Object.entries(checks).map(([key,text])=>html`<label class="wi-check"><input type="checkbox" data-attestation="${key}" required ${!complete?raw("disabled"):""}><span>${text}</span></label>`)}${!complete?html`<p class="hint">Complete the checks before approving. Sandbox evidence is recorded only after an exported invoice and its payments match QuickBooks.</p>`:""}`}
      <p class="hint">Signed payment notifications: ${ready.webhookConfigured?"configured":"not configured; scheduled reconciliation remains available"}.</p></section></div></div>${footer(!ready.ready&&complete?"Approve Live setup":null,"Back")}</form>`,async(action,element,form)=>{
      await busy(form,async()=>{
        if(action==="qb-live-setup")await open(()=>liveReview(back),"production");
        if(action==="qb-activate-live")await selectMode("production",()=>back(),"production");
        if(action==="submit"){
          const attestations=Object.fromEntries([...form.querySelectorAll("[data-attestation]")].map(input=>[input.dataset.attestation,input.checked]));
          if(Object.values(attestations).some(value=>!value))throw new Error("Complete the final review first.");
          await api("POST",path("/approve-live","production"),{ifVersion:state.modeVersion,connectionVersion:ready.connectionVersion,fingerprint:ready.fingerprint,reviewed:true,attestations});await liveReview(back);notify("Live setup approved. Choose Use Live when ready.");
        }
      });
    },back);
  }
  async function references(scope,kind,back,selected=null,apply=null,cursor=null){
    const result=await api("GET",path("/references",scope,"kind="+kind+(cursor?"&cursor="+encodeURIComponent(cursor):""))),names={customer:"QuickBooks customers",item:"QuickBooks sales items",taxcode:"QuickBooks VAT codes",term:"QuickBooks payment terms"};
    const content=item=>html`<span class="tx"><b>${item.name}</b><span>#${item.id}${item.type?" · "+item.type:""}${item.currency?" · "+item.currency:""}${kind==="term"&&item.days!==null?" · "+item.days+" days":""}</span></span>`;
    show(html`<div id="qbReferenceList" class="wi-sheet wi-choice">${title(names[kind],modeName(scope))}<div class="wi-body"><div class="group">${kind==="term"&&apply?html`<button class="item" type="button" data-sheet="qb-clear-term"><span class="tx"><b>Use the invoice’s saved due date</b><span>No QuickBooks term link</span></span></button>`:""}${result.items.length?result.items.map(item=>apply?html`<button class="item qb-reference-row" type="button" data-sheet="qb-pick" data-id="${item.id}" ${kind==="item"&&!["Service","NonInventory"].includes(item.type)?raw("disabled"):""} aria-pressed="${String(selected===item.id)}">${content(item)}${selected===item.id?svg("ok"):""}</button>`:html`<div class="item qb-reference-row">${content(item)}</div>`):html`<p class="hint">No active records on this page.</p>`}</div>${result.nextCursor?html`<button class="btn soft" type="button" data-sheet="qb-next">Next page</button>`:""}${cursor?html`<button class="btn soft" type="button" data-sheet="qb-first">First page</button>`:""}</div>${footer(null,"Back")}</div>`,async(action,element,form)=>{
      if(action==="qb-next")await busy(form,()=>references(scope,kind,back,selected,apply,result.nextCursor));
      if(action==="qb-first")await busy(form,()=>references(scope,kind,back,selected,apply));
      if(action==="qb-clear-term"&&apply)apply({id:"",name:"Use saved due date"});
      if(action==="qb-pick"&&apply){const chosen=result.items.find(item=>item.id===element.dataset.id);if(chosen)apply(chosen);}
    },back);
  }
  async function invoicePicker(scope,back,cursor=null){
    const result=await api("GET","/api/admin/wholesale/invoices"+(cursor?"?cursor="+encodeURIComponent(cursor):""));
    show(html`<div id="qbInvoicePicker" class="wi-sheet wi-choice">${title("Choose an issued invoice",modeName(scope)+" mappings")}<div class="wi-body"><div class="group">${result.invoices.length?result.invoices.map(invoice=>html`<button class="item" type="button" data-sheet="qb-pick-invoice" data-id="${invoice.id}"><span class="tx"><b>${invoice.number}</b><span>${invoice.billTo.name} · ${money(invoice.totals.grossPence)}</span></span>${svg("chev")}</button>`):html`<p class="hint">Issue an invoice from a customer order first.</p>`}</div>${result.nextCursor?html`<button class="btn soft" type="button" data-sheet="qb-next">Earlier invoices</button>`:""}</div>${footer(null,"Back")}</div>`,async(action,element,form)=>{
      await busy(form,async()=>{if(action==="qb-next")await invoicePicker(scope,back,result.nextCursor);if(action==="qb-pick-invoice"){const invoice=result.invoices.find(item=>String(item.id)===element.dataset.id);if(invoice)await openInvoice(invoice,()=>invoicePicker(scope,back,cursor),scope);}});
    },back);
  }
  async function openInvoice(invoice,back,scope=null){
    if(!scope&&invoice.accounting?.exportId){await openOperation("production",invoice.accounting.exportId,back);return;}
    const initial=await api("GET",path("/status",scope||"sandbox"));scope=scope||initial.activeEnvironment;
    const state=initial.environment===scope?initial:await api("GET",path("/status",scope));
    const listed=await api("GET",path("/exports",scope,"invoiceId="+invoice.id));
    const existing=listed.exports.find(item=>item.realmId===state.connection.realmId)||(scope==="production"?listed.exports[0]:null);
    if(existing){await openOperation(scope,existing.id,back);return;}
    if(!state.capabilities.invoicePreview){await open(back,scope);return;}
    const saved=await api("GET",path("/mappings",scope)),rates=[...new Map(invoice.lines.map(line=>[line.rateId+":"+line.vatBasisPoints,{rateId:line.rateId,basisPoints:line.vatBasisPoints,label:line.rateLabel}])).values()];
    const draft={scope,state,saved:clone(saved),customerId:saved.data.customerLinks[invoice.customerId]||"",coffeeItemId:saved.data.coffeeItemId||"",deliveryItemId:saved.data.deliveryItemId||"",termId:saved.data.termLinks[invoice.paymentTerms.id]||"",rates:rates.map(rate=>({...rate,taxCodeId:saved.data.taxMappings.find(item=>item.rateId===rate.rateId&&item.basisPoints===rate.basisPoints)?.taxCodeId||""})),reviewed:false,names:{},scrollTop:0};
    mappings(invoice,draft,back);
  }
  function mappings(invoice,draft,back){
    const scope=draft.scope,picked=(id,placeholder,kind)=>id?(draft.names[kind+":"+id]||"Reference #"+id):placeholder;
    const form=show(html`<form id="qbMappingForm" class="wi-sheet wi-wide">${title("QuickBooks invoice mappings",invoice.number+" · "+modeName(scope)+" · "+draft.state.connection.name)}<div class="wi-body"><p>Link the issued invoice to this company’s records. VAT codes must match the percentage and tax treatment.</p><div class="wi-settings-grid"><section class="wi-section">${[["customerId","QuickBooks customer","customer"],["coffeeItemId","Coffee sales item","item"],["deliveryItemId","Delivery sales item (when used)","item"],["termId","Payment terms · "+invoice.paymentTerms.label,"term"]].map(([key,name,kind])=>html`<div class="field"><span class="fl">${name}</span><button class="wi-picker" type="button" data-sheet="qb-choice" data-key="${key}" data-kind="${kind}">${picked(draft[key],kind==="term"?"Use saved due date":key==="customerId"?"Add or match automatically":"Choose a record",kind)}${svg("chev")}</button></div>`)}<p class="hint">Leave the customer empty to have automatic invoicing find this business in QuickBooks by name, or add it, when the invoice is sent. Choose one to send this invoice yourself.</p><p class="hint">The saved due date, agreed terms and payment instructions stay on the exported invoice.</p></section><section class="wi-section">${draft.rates.map((rate,index)=>html`<div class="field"><span class="fl">${rate.label} · ${rate.basisPoints/100}% sales VAT</span><button class="wi-picker" type="button" data-sheet="qb-tax" data-index="${index}">${picked(rate.taxCodeId,"Choose the matching VAT code","taxcode")}${svg("chev")}</button></div>`)}<label class="wi-check"><input id="qbMappingReview" type="checkbox" ${draft.reviewed?raw("checked"):""} required><span>I’ve reviewed the business, sales items, payment terms and VAT treatment, including zero-rated or exempt items.</span></label><p class="hint">Saving mappings and previewing do not create an accounting transaction.</p></section></div></div>${footer("Save and preview","Back to invoice")}</form>`,async(action,element,current)=>{
      draft.reviewed=current.querySelector("#qbMappingReview").checked;draft.scrollTop=current.querySelector(".wi-body").scrollTop;
      if(action==="qb-choice"){
        const key=element.dataset.key;await busy(current,()=>references(scope,element.dataset.kind,()=>mappings(invoice,draft,back),draft[key],item=>{draft[key]=item.id;draft.names[element.dataset.kind+":"+item.id]=item.name;draft.reviewed=false;mappings(invoice,draft,back);}));
      }
      if(action==="qb-tax"){
        const index=Number(element.dataset.index);await busy(current,()=>references(scope,"taxcode",()=>mappings(invoice,draft,back),draft.rates[index].taxCodeId,item=>{draft.rates[index].taxCodeId=item.id;draft.names["taxcode:"+item.id]=item.name;draft.reviewed=false;mappings(invoice,draft,back);}));
      }
      if(action==="submit")await busy(current,async()=>{
        if(!draft.coffeeItemId||draft.rates.some(rate=>!rate.taxCodeId)||!draft.reviewed)throw new Error("Choose the sales item and each VAT code, then review the mappings.");
        const taxMappings=draft.saved.data.taxMappings.filter(old=>!draft.rates.some(rate=>rate.rateId===old.rateId&&rate.basisPoints===old.basisPoints)).concat(draft.rates.map(({rateId,basisPoints,taxCodeId})=>({rateId,basisPoints,taxCodeId})));
        draft.saved=await api("PUT",path("/mappings",scope),{ifVersion:draft.saved.version,connectionVersion:draft.saved.connectionVersion,...(draft.customerId?{customer:{localId:invoice.customerId,quickbooksId:draft.customerId}}:{}),coffeeItemId:draft.coffeeItemId,deliveryItemId:draft.deliveryItemId,taxMappings,term:{localId:invoice.paymentTerms.id,quickbooksId:draft.termId},reviewed:true});
        if(!draft.customerId){toast("Mappings saved. The customer is found or added when the invoice is sent automatically.");back();return;}
        const result=await api("GET",path("/invoices/"+invoice.id+"/preview",scope));preview(invoice,result,draft.state,()=>mappings(invoice,draft,back),back);
      });
    },back);
    form.querySelector(".wi-body").scrollTop=draft.scrollTop;
  }
  function financialReview(result){
    const candidate=result.candidate;
    return candidate?html`<div class="group">${candidate.lines.map(line=>html`<div class="item"><span class="tx"><b>${line.description}</b><span>${line.quantity} · ${line.vatBasisPoints/100}% VAT · Item #${line.itemRef} · VAT #${line.taxCodeRef}</span></span><strong>${money(line.grossPence)}</strong></div>`)}</div><dl class="qb-meta"><div class="kv"><span>Customer</span><strong>${candidate.billTo.name} · #${candidate.customerRef}</strong></div><div class="kv"><span>Invoice / supply date</span><span>${day(candidate.invoiceDate)} / ${day(candidate.supplyDate)}</span></div><div class="kv"><span>Payment terms / due</span><span>${candidate.paymentTerms.label} · ${day(candidate.dueDate)}</span></div><div class="kv"><span>Net</span><strong>${money(candidate.totals.netPence)}</strong></div><div class="kv"><span>VAT</span><strong>${money(candidate.totals.vatPence)}</strong></div><div class="kv"><span>Total</span><strong>${money(candidate.totals.grossPence)}</strong></div></dl>`:"";
  }
  function preview(invoice,response,state,edit,back){
    const result=response.preview,scope=result.scope.environment;
    show(html`<form id="qbInvoicePreview" class="wi-sheet wi-wide">${title("QuickBooks "+modeName(scope)+" review",invoice.number+" · "+state.connection.name)}<div class="wi-body wi-section"><div class="wi-draft-banner"><strong>${response.exportReady?"Ready for reviewed export":"Review required"}</strong><span>No invoice has been sent to QuickBooks.</span></div>${response.exportReasons.length?html`<ul>${response.exportReasons.map(reason=>html`<li>${reason}</li>`)}</ul>`:""}${financialReview(result)}<button class="btn soft" type="button" data-sheet="qb-edit">Edit mappings</button>${!response.exportReady?html`<button class="btn soft" type="button" data-sheet="qb-setup">Open connection and readiness</button>`:""}${response.exportReady?html`<label class="wi-check"><input id="qbExportReview" type="checkbox" required><span>I’ve reviewed the ${modeName(scope)} company, invoice number, dates, totals and payment terms. Send this invoice to ${state.connection.name}.</span></label>${invoice.payment.paid?html`<label class="wi-check"><input id="qbPaidInvoiceReview" type="checkbox" required><span>This invoice is already marked paid here. I will reconcile its payment in QuickBooks; no payment is created by this export.</span></label>`:""}`:""}<p class="hint">The saved export keeps its original company, request ID and amounts when retried.</p></div>${footer(response.exportReady?"Send to "+modeName(scope):null,"Back to invoice")}</form>`,async(action,element,form)=>{
      if(action==="qb-edit"){edit();return;}
      if(action==="qb-setup"){await busy(form,()=>open(back,scope));return;}
      if(action==="submit")await busy(form,async()=>{
        if(!form.querySelector("#qbExportReview").checked)throw new Error("Review the export first.");
        const paidInvoiceConfirmed=!!form.querySelector("#qbPaidInvoiceReview")?.checked;
        if(invoice.payment.paid&&!paidInvoiceConfirmed)throw new Error("Review the payment reconciliation before sending.");
        let saved;
        try{saved=(await api("POST",path("/invoices/"+invoice.id+"/export",scope),{fingerprint:result.fingerprint,connectionVersion:response.connectionVersion,mappingVersion:response.mappingVersion,modeVersion:response.modeVersion,reviewed:true,paidInvoiceConfirmed,paidInvoiceVersion:paidInvoiceConfirmed?invoice.payment.version:undefined})).export;}
        catch(error){const found=await api("GET",path("/exports",scope,"invoiceId="+invoice.id)).catch(()=>null);saved=found?.exports.find(item=>item.realmId===state.connection.realmId);if(!saved)throw error;}
        await processQueued(scope,saved);await openOperation(scope,saved.id,back);
      });
    },back);
  }
  async function history(scope,back,cursor=null){
    const result=await api("GET",path("/exports",scope,cursor?"cursor="+encodeURIComponent(cursor):""));
    show(html`<div id="qbExportHistory" class="wi-sheet wi-wide">${title(modeName(scope)+" export history","Saved exports retain their original company")}<div class="wi-body"><div class="group">${result.exports.length?result.exports.map(row=>html`<button class="item" type="button" data-sheet="qb-open-export" data-id="${row.id}"><span class="tx"><b>${row.number}</b><span>${row.companyName} · ${stamp(row.createdAt)}</span></span><span class="end"><span class="pill ${row.state==="linked"?"ok":"warn"}">${states[row.state]||row.state}</span>${svg("chev")}</span></button>`):html`<p class="hint">No exports in this environment yet. Open an issued invoice to review and send it.</p>`}</div>${result.nextCursor?html`<button class="btn soft" type="button" data-sheet="qb-next">Earlier exports</button>`:""}</div>${footer(null,"Back")}</div>`,async(action,element,form)=>{
      await busy(form,async()=>{if(action==="qb-next")await history(scope,back,result.nextCursor);if(action==="qb-open-export")await openOperation(scope,Number(element.dataset.id),()=>history(scope,back,cursor));});
    },back);
  }
  async function openOperation(scope,id,back,{poll=0,previous=null,allocation=null,isCurrent=()=>true}={}){
    const query=allocation?new URLSearchParams({realmId:allocation.realmId,remoteId:allocation.remoteId}):"";
    const [result,state]=await Promise.all([api("GET",path("/exports/"+id+"/review",scope,query)),allocation?null:api("GET",path("/status",scope))]);
    if(!isCurrent())return;
    if(previous&&(!previous.isConnected||$("#scrim")?.hidden||previous.dataset.wiBusy))return;
    const row=result.export,observed=row.observation,active=scope===state?.activeEnvironment,sameCompany=row.realmId===state?.connection.realmId,linked=row.state==="linked",working=["queued","sending","uncertain"].includes(row.state);
    const billing=sameCompany&&!working&&workflows?.billingIssue(linked?observed?.invoice_issue:row.lastError);
    const balanceLabels={voided:"Voided",settled:"No payment due",paid:"Paid","part-paid":"Part paid",unpaid:"Unpaid"};
    const form=show(html`<div id="qbExportDetail" class="wi-sheet wi-wide ${allocation?"w-sensitive":""}">${title(row.number+" · QuickBooks "+modeName(scope),row.companyName+" · Company #"+row.realmId)}<div class="wi-body wi-section"><div class="wi-section-heading"><span class="pill ${linked?"ok":"warn"}" id="qbExportState">${states[row.state]||row.state}</span>${allocation?"":refreshButton("qb-operation-status","Refresh export status")}</div>
      ${row.lastError?html`<div class="wi-reasons" id="qbExportReason">${row.lastError}</div>`:""}${!allocation&&!sameCompany?html`<p class="wi-reasons">This export belongs to a different company. Reconnect its original ${modeName(scope)} company to continue.</p>`:""}${!active&&!linked?html`<p class="wi-reasons">${modeName(scope)} is inactive. Switch environments before retrying this saved export.</p>`:""}
      <dl class="qb-meta"><div class="kv"><span>Saved</span><span>${stamp(row.createdAt)}</span></div><div class="kv"><span>QuickBooks invoice ID</span><span>${row.numberConflict?"Not linked":row.remoteId||"Awaiting confirmation"}</span></div><div class="kv"><span>Attempts</span><span>${row.attempts}</span></div>${row.retryAt&&working?html`<div class="kv"><span>Next scheduled attempt</span><span>${stamp(row.retryAt)}</span></div>`:""}</dl>
      ${linked?html`<section class="wi-section"><div class="wi-section-heading"><h3>Payment status</h3>${sameCompany?refreshButton("qb-balance","Check payment in QuickBooks"):""}</div><p><strong>${balanceLabels[observed?.status]||"Balance unconfirmed"}</strong>${observed?.status&&observed.status!=="review"&&Number.isSafeInteger(observed.outstanding_pence)?html`<span class="num"> · ${money(observed.outstanding_pence)} outstanding</span>`:""}</p>${observed?.payment_voided&&observed.status!=="voided"?html`<p class="hint">Payment voided in QuickBooks.</p>`:""}${observed?.invoice_issue?html`<p class="hint">${observed.invoice_issue}</p>`:""}${observed?.reason?html`<p class="wi-reasons">${observed.reason}</p>`:""}<p class="hint">Checked ${stamp(observed?.observed_at)}. ${scope==="sandbox"?"Sandbox balances are for testing and are never shown to customers.":"Record payments in QuickBooks. Verified remaining balances appear in the customer’s invoices."}</p></section>`:""}
      <details class="qb-review" ${!linked?raw("open"):""}><summary>Saved invoice review</summary>${financialReview(result.preview)}</details>
      ${billing?html`<div class="row"><button class="btn soft" type="button" data-sheet="qb-review-billing">Review billing address</button></div>`:""}
      ${!linked&&!working&&active&&sameCompany?html`<div class="row">${result.canCorrectNumber?html`<button class="btn" type="button" data-sheet="qb-correct-number" aria-describedby="qbExportReason">Use next available number</button>`:""}<button class="btn ${result.canCorrectNumber?"soft":""}" type="button" data-sheet="qb-retry" ${row.numberConflict&&row.lastError?raw('aria-describedby="qbExportReason"'):""}>Review and retry original export</button>${row.remoteId&&!row.numberConflict?html`<button class="btn soft" type="button" data-sheet="qb-adopt">Link existing invoice</button>`:""}</div>`:""}${allocation?"":html`<p class="hint">Retrying the same invoice uses its existing company and request ID.</p>`}</div>${footer(null,allocation?"Back to receipt":"Back")}</div>`,async(action,element,current)=>{
      if(allocation)return;
      if(action==="qb-retry"||action==="qb-adopt"){operationConfirmation(action,row,result,state,back);return;}
      await busy(current,async()=>{
        if(action==="qb-review-billing"){await workflows.openBilling(id,scope,()=>openOperation(scope,id,back));return;}
        if(action==="qb-correct-number"){await openNumberCorrection(scope,id,()=>openOperation(scope,id,back));return;}
        if(action==="qb-balance"){await api("POST",path("/exports/"+id+"/refresh",scope),{});notify("Payment status checked.");}
        await openOperation(scope,id,back);
      });
    },back);
    // Short polling only while this exact window is open; scheduled recovery continues on the server.
    if(!allocation&&working&&poll<8)setTimeout(async()=>{
      if(!form.isConnected||$("#scrim")?.hidden||form.dataset.wiBusy||document.hidden)return;
      try{await openOperation(scope,id,back,{poll:poll+1,previous:form});}
      catch(error){if(form.isConnected&&!$("#scrim")?.hidden){const output=form.querySelector("#wiError");if(output)output.textContent=error.message;}}
    },2000);
    return form;
  }
  async function openNumberCorrection(scope,id,back){
    const endpoint=path("/exports/"+id+"/correct-number",scope),review=await api("GET",endpoint);
    const requestKey=crypto.randomUUID(),blocking=review.blockingInvoice;
    const privateValue=value=>html`<span class="ph-private"><span class="ph-private-value">${value}</span><span class="ph-private-mask">Hidden</span></span>`;
    const blockingTotal=Number.isSafeInteger(blocking?.totalPence)
      ? new Intl.NumberFormat("en-GB",{style:"currency",currency:blocking.currency||"GBP"}).format(blocking.totalPence/100):"";
    show(html`<form id="qbNumberCorrection" class="wi-sheet wi-choice ph-billing-sheet">${title("Use next available number",review.business)}
      <div class="wi-body wi-section"><dl class="qb-meta"><div class="kv"><dt>Issued invoice number</dt><dd>${review.number}</dd></div><div class="kv"><dt>Next available number</dt><dd>${review.nextNumber}</dd></div><div class="kv"><dt>QuickBooks company</dt><dd>${review.company}</dd></div></dl>
      ${review.blockingRecord?html`<p class="hint">${review.blockingRecord}</p>`:""}
      ${blocking?html`<section class="wi-section ph-invoice-paper"><h3>Existing QuickBooks invoice</h3><dl class="iw-pairs">
        <div><dt>Invoice number</dt><dd>${privateValue(blocking.number)}</dd></div>
        <div><dt>QuickBooks record</dt><dd>${privateValue(blocking.remoteId)}</dd></div>
        <div><dt>Customer</dt><dd>${privateValue(blocking.customerName || "Customer #" + blocking.customerRef)}</dd></div>
        ${blocking.invoiceDate?html`<div><dt>Invoice date</dt><dd>${day(blocking.invoiceDate)}</dd></div>`:""}
        ${blockingTotal?html`<div><dt>Invoice total</dt><dd>${privateValue(blockingTotal)}</dd></div>`:""}
      </dl></section>`:""}
      <p>The website invoice, PDF and QuickBooks export for ${review.business} will use ${review.nextNumber}. Dates and amounts stay the same. The corrected copy shows the former number.</p>
      ${review.automatic?html`<p class="hint">QuickBooks email follows your automatic invoicing settings after export.</p>`:""}
      <button class="btn soft" type="button" data-sheet="qb-number-refresh" hidden>Check next number again</button>
      <label class="wi-check"><input id="qbNumberReviewed" type="checkbox" required><span>I’ve checked the customer, company and invoice numbers.</span></label></div>${footer("Use "+review.nextNumber+" and retry export","Back")}</form>`,async(action,_element,form)=>{
      if(action==="qb-number-refresh"){await busy(form,()=>openNumberCorrection(scope,id,back));return;}
      if(action!=="submit")return;
      await busy(form,async()=>{
        if(!form.querySelector("#qbNumberReviewed").checked)throw new Error("Review the invoice number correction first.");
        let saved;
        try { saved=await api("POST",endpoint,{ifVersion:review.version,nextNumber:review.nextNumber,requestKey,reviewed:true}); }
        catch (error) {
          if(error.status===409)form.querySelector('[data-sheet="qb-number-refresh"]').hidden=false;
          throw error;
        }
        await processQueued(scope,saved.export);
        await back();
        toast("Corrected invoice number to "+saved.correction.number+".");
      });
    },back);
  }
  function operationConfirmation(action,row,result,state,back){
    const adopt=action==="qb-adopt";
    show(html`<form id="qbOperationConfirm" class="wi-sheet wi-wide">${title(adopt?"Link existing QuickBooks invoice":"Retry original export",row.number+" · "+row.companyName)}<div class="wi-body wi-section">${financialReview(result.preview)}<p>${adopt?"The server will compare the existing invoice’s customer, dates, items, VAT and totals before linking it. Linking an existing invoice does not count as a successful Sandbox create test.":"Retry the saved request with its original invoice number, company and amounts. If QuickBooks already received it, the server checks that invoice before doing anything else."}</p>
    ${!adopt&&result.automatic?html`<p class="hint">This reviewed retry leaves invoice emailing to you.</p>`:""}
    <label class="wi-check"><input id="qbOperationReview" type="checkbox" required><span>I’ve reviewed the original company and invoice details.</span></label>
    ${!adopt&&result.paidLocally?html`<label class="wi-check"><input id="qbRetryPaidReview" type="checkbox" required><span>I’ve reviewed the recorded payment and will reconcile it in QuickBooks.</span></label>`:""}</div>${footer(adopt?"Check and link invoice":"Retry original export","Keep export")}</form>`,async(pressed,element,form)=>{
      if(pressed!=="submit")return;
      await busy(form,async()=>{
        if(!form.querySelector("#qbOperationReview").checked)throw new Error("Review the saved invoice first.");
        const paidInvoiceConfirmed=!!form.querySelector("#qbRetryPaidReview")?.checked;
        const approval=adopt?{remoteId:row.remoteId}:{paidInvoiceConfirmed,paidInvoiceVersion:paidInvoiceConfirmed?(result.paidInvoiceVersion??undefined):undefined};
        const saved=await api("POST",path("/exports/"+row.id+(adopt?"/link-existing":"/retry"),row.environment),{ifVersion:row.version,modeVersion:state.modeVersion,reviewed:true,...approval});
        await processQueued(row.environment,saved.export);
        await openOperation(row.environment,row.id,back);
      });
    },()=>openOperation(row.environment,row.id,back));
  }
  const rejectedReceiptSuggestions = new WeakSet();
  async function customerHistory() {
    await window.SCAdminAssets.load("qb-customer-history");
    return window.WholesaleQuickBooksHistory({api,html,raw,svg,show,title,footer,field,busy,money,stamp,day,
      connect:returnToHistory=>open(returnToHistory,"production")});
  }
  return{open,openActivity:()=>open(done,null,true),openInvoice,openNumberCorrection,
    async openCustomerHistory(links = false) {
      const route = location.href;
      const history = await customerHistory();
      if (route === location.href) return links ? history.openLinks(done) : history.open(done);
    },
    openReceiptAllocation: (allocation,back,isCurrent) => openOperation("sandbox",allocation.exportId,back,{allocation,isCurrent}),
    async reviewReceiptMatch(data, back, finish, privateValue, forCredit = false) {
      const { receipt } = data;
      return (await customerHistory()).openReceiptLink(data, back, finish, {
        privateValue, forCredit, ignoreSuggestion: rejectedReceiptSuggestions.has(receipt),
        onSuggestionChanged: () => rejectedReceiptSuggestions.add(receipt),
      });
    },
    openSandboxMappings: back => open(back, "sandbox"),
  };
};
