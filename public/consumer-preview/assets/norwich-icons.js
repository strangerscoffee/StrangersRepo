const icons = {
  daylight: '<circle cx="12" cy="12" r="4.3"/><path d="M12 1v2m11 9h-2m-9 11v-2M1 12h2m1.2-7.8 1.6 1.6m14-1.6-1.6 1.6m1.6 14-1.6-1.6m-14 1.6 1.6-1.6"/>',
  night: '<path d="M20.8 14a9.4 9.4 0 0 1-11-11 9.4 9.4 0 1 0 11 11Z"/><path d="M17 2v6m-3-3h6"/>',
  search: '<circle cx="10.3" cy="10.3" r="7.5"/><path d="m16 16 5.4 5.4"/>',
  truck: '<path d="M2 17V5h12v12H8m6-9h4l4 5v4h-2m-6 0h2m-14 0h2m11-4h6"/><circle cx="6" cy="17.5" r="2.2"/><circle cx="18" cy="17.5" r="2.2"/>',
};

export function norwichIcon(name) {
  return `<svg class="norwich-icon norwich-icon-${name}" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round" stroke-linecap="round">${icons[name]}</svg>`;
}
