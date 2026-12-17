// Shared wholesale sign-in UI and the Customers directory labels.
(() => {
  'use strict';

  const accessLabels = {
    pending: 'Pending approval', active: 'Active', disabled: 'Sign-in disabled', declined: 'Declined', none: 'No sign-in',
  };
  const accessTones = { pending: 'amber', active: 'teal', disabled: 'neutral', declined: 'neutral' };

  const modeLabel = customer => customer.source === 'wholesale' ? 'Wholesale' : customer.mode === 'preview' ? 'Consumer preview' : 'Consumer';
  const statusLabel = customer => accessLabels[customer.accessStatus] || customer.status;

  function statusFilter({el, value, onChange, access, billing}) {
    const options = [['all', 'All statuses']];
    if (access) options.push(...Object.entries(accessLabels));
    if (billing) options.push(['overdue', 'Overdue invoice']);
    const select = el('select', {'aria-label': 'Customer status', onchange: event => onChange(event.currentTarget.value)},
      ...options.map(([id, label]) => el('option', {value: id}, label)));
    select.value = options.some(([id]) => id === value) ? value : 'all';
    return select;
  }

  function quickBooksRow(item, {el, avatar, rowBody, badge, date, icon, signal}) {
    const detail = item.company && item.company !== item.name ? item.company : null;
    const row = el('button', {type: 'button', class: 'crm-directory-row', 'aria-haspopup': 'dialog', onclick: showDetails},
      el('div', {class: 'crm-directory-identity'}, avatar(item.name),
        rowBody(item.name, el('span', {class: 'crm-directory-email'}, detail ? detail + ' · ' : null, '#' + item.customerId))),
      el('div', {class: 'crm-directory-meta'},
        el('span', {class: 'crm-directory-source'}, badge('QuickBooks', '')),
        el('span', {class: 'crm-directory-activity'}, 'Updated ', date(item.refreshedAt)),
        el('span', {class: 'crm-directory-status'}, badge('Unlinked', ''))),
      el('span', {class: 'crm-directory-arrow', 'aria-hidden': 'true'}, icon('chev')));

    function showDetails() {
      const note = (...text) => el('p', {class: 'crm-sub'}, ...text);
      const title = 'QuickBooks customer #' + item.customerId;
      const receipt = item.latestReceipt;
      const dialog = el('dialog', {class: 'crm-menu-dialog crm-quickbooks-dialog', 'aria-label': title},
        el('form', {method: 'dialog'},
          el('header', {}, el('p', {class: 'crm-sub'}, title), el('h2', {}, item.name)),
          detail ? note('Company · ', detail) : null,
          item.displayName && ![detail, item.name].includes(item.displayName) ? note('Display name · ', item.displayName) : null,
          note('Directory updated ', date(item.refreshedAt)),
          el('p', {class: 'crm-quickbooks-state'}, 'No verified wholesale link. This record is read-only.'),
          receipt ? null : note('No current receipts for this QuickBooks customer.'),
          el('footer', {}, el('button', {class: 'btn soft', type: 'submit'}, 'Close'),
            receipt ? el('a', {class: 'btn', href: '#payment-hub/payments?' + new URLSearchParams(receipt)},
              'Latest receipt') : null)));
      const dispose = () => {
        signal.removeEventListener('abort', dispose);
        dialog.remove();
      };
      signal.addEventListener('abort', dispose, {once: true});
      dialog.addEventListener('close', () => {
        dispose();
        if (row.isConnected && !signal.aborted) row.focus({preventScroll: true});
      }, {once: true});
      document.body.append(dialog);
      dialog.showModal();
    }
    return row;
  }

  function access(ui) {
    const {customer, has, signal, accountRequest, el, block, row, rows, note, badge, action, dayLabel, editor, openCustomerTool} = ui;
    if (customer.source !== 'wholesale' || !has('access')) return null;

    const content = el('div', {}, el('p', {class: 'ac-note', role: 'status'}, 'Loading shared sign-in…'));
    const panel = block('Wholesale sign-in', content);
    const decisions = {
      approve: ['Approve access', 'The business can sign in with the username and password from its registration.'],
      decline: ['Decline registration', 'The business will be unable to sign in with this registration.'],
      enable: ['Enable sign-in', 'The business can sign in again using its saved credentials.'],
      disable: ['Disable sign-in', 'Everyone signed in to this business account will be signed out.'],
    };

    async function load() {
      if (signal.aborted) return;
      try {
        const {account, application} = await accountRequest('/access', {signal});
        if (!signal.aborted && content.isConnected) draw(account, application);
      } catch (error) {
        if (!signal.aborted && content.isConnected) {
          content.replaceChildren(el('p', {class: 'ac-error', role: 'alert'}, error.message || 'Unable to load the shared sign-in.'),
            action('Try again', load));
        }
      }
    }

    function confirmDecision(decision, account) {
      const [label, prompt] = decisions[decision];
      editor(label, [], () => accountRequest('/access', {method: 'PUT', body: {ifVersion: account.version, decision}, signal}),
        {submit: label, hint: customer.name + '. ' + prompt});
    }

    function resetPassword(account) {
      const title = 'Reset shared password';
      const resultTitle = 'Temporary password';
      const close = label => action(label, () => dialog.close());
      const errorText = el('p', {class: 'ac-error', role: 'alert'});
      const submit = el('button', {type: 'submit', class: 'ac-button ac-primary'}, 'Reset password');
      const cancel = close('Cancel');
      const form = el('form', {}, el('header', {}, el('h2', {}, title)),
        note(customer.name + ' · ' + account.username),
        note('This signs out everyone who uses this business account. Send the temporary password securely to the business. They will choose a new password when they sign in.'),
        errorText, el('footer', {}, cancel, submit));
      const dialog = el('dialog', {class: 'ac-dialog ac-access-dialog', 'aria-label': title}, form);

      const dispose = () => {
        signal.removeEventListener('abort', dispose);
        dialog.replaceChildren();
        dialog.remove();
      };
      signal.addEventListener('abort', dispose, {once: true});
      dialog.addEventListener('close', () => {
        dispose();
        panel.querySelector('[data-reset-password]')?.focus({preventScroll: true});
      }, {once: true});
      dialog.addEventListener('cancel', event => {
        if (submit.isConnected && submit.disabled) event.preventDefault();
      });
      form.onsubmit = async event => {
        event.preventDefault();
        if (submit.disabled) return;
        errorText.textContent = '';
        submit.disabled = true;
        cancel.disabled = true;
        try {
          const {temporaryPassword} = await accountRequest('/access/reset-password', {
            method: 'POST', body: {ifVersion: account.version}, signal,
          });
          if (signal.aborted || !dialog.open) return;
          showPassword(temporaryPassword);
          void load();
        } catch (error) {
          if (!signal.aborted && dialog.open) errorText.textContent = error.message || 'Unable to reset the shared password.';
        } finally {
          submit.disabled = false;
          cancel.disabled = false;
        }
      };
      // Keep the reset result in the current dialog and clear it when it closes.
      function showPassword(password) {
        const secret = el('code', {class: 'ac-temporary-password'}, password);
        const copyStatus = el('p', {class: 'ac-note', role: 'status'});
        const copy = action('Copy password', async () => {
          try {
            await navigator.clipboard.writeText(secret.textContent);
            copyStatus.textContent = 'Copied.';
          } catch {
            copyStatus.textContent = 'Select the password to copy it.';
          }
        }, true);
        dialog.setAttribute('aria-label', resultTitle);
        form.replaceChildren(el('header', {}, el('h2', {}, resultTitle)), note(account.username), secret,
          note('This password is shown once. Share it securely with the business.'), copyStatus,
          el('footer', {}, close('Done'), copy));
        copy.focus();
      }

      panel.append(dialog);
      dialog.showModal();
    }

    function draw(account, application) {
      const message = el('p', {class:'ac-note', role:'status'});
      function option(label, tool) {
        const opener = action(label, async () => {
          if (message.hasAttribute('aria-busy')) return;
          message.setAttribute('aria-busy','true');
          message.textContent = 'Checking sign-in…';
          try {
            await openCustomerTool(tool, {opener, id:customer.id.slice('wholesale:'.length),
              accountVersion:account?.version, signal, onSaved:load});
            message.textContent = '';
          } catch (error) {
            if (!signal.aborted) message.textContent = error.message || 'Unable to open this tool. Try again.';
          } finally { message.removeAttribute('aria-busy'); }
        });
        opener.setAttribute('aria-haspopup','dialog');
        if (tool === 'signin') opener.id = 'crmSignInAction';
        return opener;
      }
      if (!account) {
        content.replaceChildren(note('This business has no wholesale sign-in.'));
        if (!openCustomerTool) return;
        const controls = el('div', {class:'ac-access-actions'}, option('Create sign-in', 'signin'));
        if (customer.email) controls.append(option('Invite to order online', 'invite'));
        else content.append(note('To send an invitation, add a business email in Edit customer.'));
        content.append(controls, message);
        return;
      }
      const status = account.accessStatus;
      const pending = status === 'pending';
      const actions = pending ? [action('Decline registration', () => confirmDecision('decline', account)),
        action('Approve access', () => confirmDecision('approve', account), true)] : [];
      if (openCustomerTool) actions.push(option('Manage sign-in', 'signin'));
      if (status === 'active' || status === 'disabled') {
        const decision = status === 'active' ? 'disable' : 'enable';
        const reset = action('Reset shared password', () => resetPassword(account));
        reset.dataset.resetPassword = '';
        actions.push(reset, action(decisions[decision][0], () => confirmDecision(decision, account)));
      }
      const detail = pending ? 'Applied ' + dayLabel(account.appliedAt) : account.lastLoginAt
        ? 'Last signed in ' + dayLabel(account.lastLoginAt) : 'No sign-in recorded';
      // A refresh can finish after the dialog hands focus back to the previous button.
      const restoreResetFocus = content.querySelector('[data-reset-password]') === document.activeElement;
      const restoreSignInFocus = content.querySelector('#crmSignInAction') === document.activeElement;
      content.replaceChildren(note('One shared sign-in for the whole business.'), rows(
        row(account.username, detail, badge(accessLabels[status], accessTones[status]),
          account.mustChange ? 'A password change is required at the next sign-in.' : null),
        application && (application.contact || application.phone)
          ? row('Application contact', [application.contact, application.phone].filter(Boolean).join(' · ')) : null,
        actions.length ? el('div', {class: 'ac-access-actions'}, ...actions) : null), message);
      if (restoreResetFocus) content.querySelector('[data-reset-password]')?.focus({preventScroll: true});
      if (restoreSignInFocus) content.querySelector('#crmSignInAction')?.focus({preventScroll: true});
    }

    void load();
    return panel;
  }

  window.AdminCrmAccountDirectory = Object.freeze({access, modeLabel, statusLabel, statusFilter, quickBooksRow});
})();
