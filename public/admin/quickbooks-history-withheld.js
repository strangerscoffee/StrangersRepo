// Published exceptions are read on demand from the current Live snapshot.
window.WholesaleQuickBooksWithheld = function ({html,svg,show,title,footer,money,stamp,formatDay,formatCount,countLabel,kinds,period,action,read,cancel}) {
  const loading = () => html`<p class="hint" data-qh-loading="withheld" role="status" hidden>Loading withheld documents…</p>`;
  const accountName = group => group.business || group.businessId || group.customerName || (group.customerRef ? `QuickBooks customer #${group.customerRef}` : "Customer not supplied");
  const accountSource = group => group.businessId ? "Verified wholesale business" : "QuickBooks customer";
  const known = pence => Number.isSafeInteger(pence) ? money(pence) : "Amount unavailable";
  const unknown = count => countLabel(count,"amount unavailable","amounts unavailable");
  const pageControls = (offset, page) => offset || page.nextOffset != null ? html`<div class="wi-quick-actions" role="group" aria-label="Result pages">
    ${offset ? action("Previous page","qh-held-prev") : ""}${page.nextOffset != null ? action("Next page","qh-held-next") : ""}
    </div>` : "";
  const range = (offset, length, total) => length ? `${formatCount(offset+1)}–${formatCount(offset+length)} of ${formatCount(total)}` : "";

  return async function open(origin, run, company, overview) {
    const params = offset => new URLSearchParams({environment:"production",id:run.id,offset});
    async function accounts(current, offset, restore) {
      const page=await read(current,params(offset));
      if (!page) return;
      const form=show(html`<form class="wi-sheet wi-wide qb-history-sheet qb-held-sheet">${title("Withheld documents",company)}
        <div class="wi-body"><section class="wi-section qb-held-summary"><h3>${countLabel(page.withheldCount,"document withheld","documents withheld")}</h3>
          <p class="hint">${period(run)} · Published ${stamp(run.publishedAt)}</p>
          ${page.withheldCount ? html`<p>${Number.isSafeInteger(page.knownNetPence) ? html`<strong>${money(page.knownNetPence)}</strong> known net, excluding VAT` : "No verified GBP amount"}
            ${page.unknownAmounts ? html`<span class="hint"> · ${unknown(page.unknownAmounts)}</span>` : ""}</p>` : ""}
          <p class="hint">${page.release.count == null ? "A release count appears after two comparable automatic checks." :
            `${countLabel(page.release.count,"previously withheld document matched","previously withheld documents matched")} since the automatic check on ${stamp(page.release.previousPublishedAt)}.`}</p>
        </section>
        ${page.groups.length ? html`<section class="wi-section"><div class="wi-section-heading"><h3>Accounts and reasons</h3>
          <span class="hint">${range(offset,page.groups.length,page.total)}</span></div>
          <ul class="group qb-held-list">${page.groups.map((group,index)=>html`<li><button type="button" class="item qb-held-row" data-sheet="qh-held-group" data-index="${index}">
            <span class="qb-held-text"><strong>${accountName(group)}</strong><small>${accountSource(group)}${group.customerRef ? " · #"+group.customerRef : ""}</small>
              <span>${group.reason}</span></span>
            <span class="qb-held-amount"><b>${countLabel(group.count,"document","documents")}</b><span>${known(group.knownNetPence)}</span>
              ${group.unknownAmounts && group.knownNetPence != null ? html`<small>${unknown(group.unknownAmounts)}</small>` : ""}</span>${svg("chev")}
          </button></li>`)}</ul></section>` : html`<p class="wi-section">${page.total ? "This page is now empty." : "No documents are currently withheld."}</p>`}
        ${pageControls(offset,page)}${loading()}</div>${footer(null,"Back to history")}</form>`, async (pressed,element,view)=>{
        if (pressed==="qh-held-group") {
          const index=Number(element.dataset.index),group=page.groups[index];
          if (group) await documents(view,group,0,{offset,index,scroll:view.querySelector(".wi-body").scrollTop});
        }
        if (pressed==="qh-held-prev") await accounts(view,Math.max(0,offset-30));
        if (pressed==="qh-held-next" && page.nextOffset!=null) await accounts(view,page.nextOffset);
      },()=>{cancel(form);return overview();});
      form.querySelector(".wi-close")?.setAttribute("aria-label","Close withheld documents");
      if (restore) {
        form.querySelector(".wi-body").scrollTop=restore.scroll;
        form.querySelector(`[data-sheet="qh-held-group"][data-index="${restore.index}"]`)?.focus({preventScroll:true});
      }
    }

    async function documents(current, group, offset, backTo) {
      const filter=params(offset);
      Object.entries({view:"documents",customerRef:group.customerRef||"",businessId:group.businessId||"",reasonCode:group.reasonCode})
        .forEach(([key,value])=>filter.set(key,value));
      const page=await read(current,filter);
      if (!page) return;
      const form=show(html`<form class="wi-sheet wi-wide qb-history-sheet qb-held-sheet">${title(accountName(group),company)}
        <div class="wi-body"><section class="wi-section qb-held-summary"><h3>${countLabel(page.total,"withheld document","withheld documents")}</h3>
          <p class="hint">${accountSource(group)}${group.customerRef ? " · QuickBooks #"+group.customerRef : ""}</p><p>${group.reason}</p>
          ${page.total ? html`<p class="hint">Net amounts exclude VAT. ${page.unknownAmounts ? unknown(page.unknownAmounts)+"." : ""}</p>` : ""}</section>
        ${page.documents.length ? html`<ul class="group qb-held-list">${page.documents.map(doc=>html`<li class="qb-history-match-row">
          <div><strong>${kinds[doc.kind]||doc.kind}${doc.number ? " · "+doc.number : ""}</strong><span class="hint">${formatDay(doc.day)} · QuickBooks document #${doc.id}</span>
          ${doc.customerRef ? html`<span class="hint">QuickBooks customer #${doc.customerRef}</span>` : ""}</div><strong class="qb-held-document-amount" data-known="${Number.isSafeInteger(doc.netPence)}">${known(doc.netPence)}</strong></li>`)}</ul>
          <p class="hint">${range(offset,page.documents.length,page.total)} documents</p>` : html`<p class="wi-section">No documents on this page still meet these conditions.</p>`}
        ${pageControls(offset,page)}${loading()}</div>${footer(null,"Back to accounts and reasons")}</form>`, async (pressed,element,view)=>{
        if (pressed==="qh-held-prev") await documents(view,group,Math.max(0,offset-30),backTo);
        if (pressed==="qh-held-next" && page.nextOffset!=null) await documents(view,group,page.nextOffset,backTo);
      },()=>{cancel(form);return accounts(form,backTo.offset,backTo);});
      form.querySelector(".wi-close")?.setAttribute("aria-label","Back to accounts and reasons");
    }
    await accounts(origin,0);
  };
};
