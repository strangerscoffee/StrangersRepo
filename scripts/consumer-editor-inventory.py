"""Build the consumer editor's list of editable places from the shipped retail HTML.

Each place has one fixed name, data-edit="<page>.<name>", and saved edits are found by it (docs/shop-editor.md).
Building the list stops with every problem it finds: a place without a name, a name used twice, or a name that isn't valid."""
import argparse
from dataclasses import dataclass, field
from html.parser import HTMLParser
import json
from pathlib import Path
import re

BASE = Path(__file__).resolve().parents[1] / 'public' / 'consumer-preview'
ASSETS = BASE / 'assets'
# Each storefront page's folder and layout root, then its sections: the fixed part of data-edit="<page>.section-<id>" and a label.
PAGES = {
    'home': ('Home', '', 'main', [('hero', 'Hero'), ('featured', 'On the roaster'), ('visit', 'Visit the roastery'), ('social', 'Instagram')]),
    'shop': ('Online shop', 'coffee', 'main', [('hero', 'Shop introduction'), ('catalogue', 'Coffee catalogue'), ('information', 'Gifts and shop information')]),
    'locations': ('Locations', 'location', 'main', [('intro', 'Introduction'), ('locations', 'Café locations'), ('story', 'Coffee in Norwich')]),
    'about': ('About', 'about', 'main', [('intro', 'Introduction'), ('story', 'Our story'), ('links', 'Explore more')]),
    'guides': ('Brew guides', 'brewguides', 'main', [('intro', 'Introduction'), ('recipes', 'Brewing recipes')]),
    'contact': ('Contact', 'contact', '.support-page', [('contact', 'Contact and enquiry form'), ('links', 'More help')]),
    'shipping': ('Shipping & returns', 'shipping', '.support-page', [('intro', 'Introduction'), ('quick-links', 'Quick links'), ('note', 'Preview notice'), ('policy', 'Shipping policy'), ('links', 'More help')]),
    'privacy': ('Privacy policy', 'privacy-policy', '.support-page', [('intro', 'Introduction'), ('note', 'Preview notice'), ('policy', 'Privacy policy'), ('links', 'More help')]),
    'terms': ('Terms & conditions', 'terms-conditions', '.support-page', [('intro', 'Introduction'), ('quick-links', 'Quick links'), ('note', 'Preview notice'), ('policy', 'Terms'), ('links', 'More help')]),
    'account': ('My account', 'account', '#account-page', [('hero', 'Account introduction'), ('access', 'Sign-in and account access'), ('dashboard', 'Account and orders')]),
    'checkout': ('Checkout', 'checkout', 'main', [('heading', 'Checkout header'), ('checkout', 'Checkout form and tracking')]),
}
LOCKED = {'catalogue', 'contact', 'checkout', 'access', 'dashboard', 'policy', 'note'}
VOID = set('area base br col embed hr img input link meta param source track wbr'.split())
TEXT = set('h1 h2 h3 h4 h5 p summary figcaption dt dd li a button label legend'.split())
INLINE = set('em i strong b span small br abbr code'.split())
SKIP = {'script','style','template','noscript','svg','input','output','select','textarea','address'}
NAME = re.compile(r'([a-z]+)\.([a-z][a-z0-9]*(?:-[a-z0-9]+)*)(@[a-z0-9]+(?:-[a-z0-9]+)*)?')
# Stock/price, live social posts, personal information, transactional feedback and notices belong to the application.
IGNORE_ID = {'home-roasting-grid','home-social-posts','products','shelf-status','account-access-status','account-title',
             'account-access-title','account-access-copy','account-hero-label','account-auth','account-order-history',
             'account-saved-address','account-save-status','account-dashboard-status','account-edit-address',
             'retail-checkout-heading','account-help-copy','contact-status','account-no-address','account-profile-hint'}
IGNORE_CLASS = {'support-preview-note', 'shop-gift-price', 'gift-price', 'form-error'}
# Words on the page that admins can't edit, on purpose. They're part of how the page works.
FIXED_WORDS = {('shop', 'Search coffees'), ('shop', 'In stock only'), ('about', '10 Dove Street, Norwich'),
               ('contact', 'Use this form for help with the retail preview. For orders from our current online shop, use the shop’s contact form.')}

@dataclass
class Node:
    tag: str
    attrs: dict
    parent: 'Node | None' = None
    children: list = field(default_factory=list)
    def elements(self):
        return [n for n in self.children if isinstance(n, Node)]
    def text(self):
        return ''.join(n.text() if isinstance(n, Node) else n for n in self.children)

class Tree(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.current = Node('document', {})
        self.all = []
    def handle_starttag(self, tag, attrs):
        node = Node(tag, dict(attrs), self.current)
        self.current.children.append(node)
        self.all.append(node)
        if tag not in VOID:
            self.current = node
    def handle_endtag(self, tag):
        n = self.current
        while n.parent and n.tag != tag:
            n = n.parent
        if n.parent:
            self.current = n.parent
    def handle_data(self, data):
        self.current.children.append(data)

def matches(n, selector):
    if selector[0] == '.':
        return selector[1:] in n.attrs.get('class','').split()
    if selector[0] == '#':
        return n.attrs.get('id') == selector[1:]
    return n.tag == selector

def inline_template(node):
    """Only reproduce the site's plain typographic tags. Controls and attributes stay native."""
    parts = []
    for child in node.children:
        if isinstance(child, str):
            parts.append(child)
        else:
            if child.tag not in {'em', 'strong', 'b', 'i', 'br'} or child.attrs:
                return None
            children = inline_template(child)
            if children is None:
                return None
            parts.append([child.tag, *children])
    return parts

def place_of(node, page):
    """The node's place on this page: its name, and whether it repeats another. Other pages' names don't count."""
    found = NAME.fullmatch(node.attrs.get('data-edit') or '')
    return (found[2], bool(found[3])) if found and found[1] == page else None

def described(node):
    return '<' + node.tag + '> ' + repr(' '.join(node.text().split())[:60] or node.attrs.get('src', ''))

def names_inside(node):
    return any('data-edit' in child.attrs or names_inside(child) for child in node.elements())

def is_text(n, page):
    value = ' '.join(n.text().split())
    return (value and all(c.tag in INLINE for c in n.elements())
        and not any(ch.tag in ('a','button','input','select') for ch in n.elements())
        and not (n.tag == 'button' and page in ('checkout','account')))

def fields_at(n, page, section, name):
    """What can be edited at one place. A name decides it, whatever tag the page uses, except that only a link has an
    address and only an image has a photograph and a description."""
    value = ' '.join(n.text().split())
    fields = []
    def add(id, kind, default, label):
        fields.append(dict(id=id, label=label, place=name, kind=kind, default=default, section=section))
    if n.tag == 'img':
        filename = n.attrs.get('src','').split('/')[-1]
        label = n.attrs.get('alt') or filename.split('.')[0].replace('-',' ').capitalize()
        add(name, 'image', 'asset:' + filename, label[:100])
        add(name + '-alt', 'alt', n.attrs.get('alt',''), label[:80]+' · alternative text')
        return fields
    if n.tag == 'a' and n.attrs.get('href') and page not in ('checkout','account'):
        add(name + '-link', 'link', n.attrs['href'], (value[:60] or n.attrs.get('aria-label','') or 'Photo')+' · link')
    if is_text(n, page):
        add(name, 'text', value, value[:84] + ('…' if len(value)>84 else ''))
        if n.elements() and (formatting := inline_template(n)):
            fields[-1]['inline'] = formatting
    return fields

def walk(n, page, section, fields, problems, sections):
    """Collect the editable places in document order."""
    place = place_of(n, page)
    if place and place[0].startswith('section-'):
        id = place[0][len('section-'):]
        if section:
            problems.append(f'{page}: section {id} is inside section {section}. Keep sections side by side.')
        if id not in sections:
            problems.append(f'{page}: section {id} isn\'t listed in PAGES.')
        section, place = id, None
        sections[id] = sections.pop(id, 0) + 1  # leaves the sections in the page's own order
    if n.tag in SKIP or n.attrs.get('id') in IGNORE_ID or any(c in IGNORE_CLASS for c in n.attrs.get('class','').split()):
        return
    if n.attrs.get('role') in ('status','alert') or n.attrs.get('aria-live') or 'data-cart-message' in n.attrs:
        return
    found = fields_at(n, page, section, place[0]) if place else []
    if place and not place[1]:
        fields.extend(found)
        if not found:
            problems.append(f'{page}.{place[0]}: nothing here can be edited. Put the name on the text, link or image itself.')
        if section is None:
            problems.append(f'{page}.{place[0]}: this place is outside every section.')
    if not place:
        photo = n.tag == 'img' and n.attrs.get('src','').startswith('/consumer-preview/assets/')
        link = n.tag == 'a' and n.attrs.get('href') and page not in ('checkout','account')
        words = ' '.join(n.text().split())
        fixed = words.startswith('From £') or (page, words) in FIXED_WORDS or (n.tag == 'button' and page in ('checkout','account'))
        text = n.tag in TEXT and is_text(n, page) and not names_inside(n) and not fixed
        # Words directly in any other element, such as a new <div> or <span>, or beside a named link.
        loose = not text and not fixed and any(isinstance(child, str) and re.search(r'\w', child) for child in n.children)
        if section and (photo or link or text or loose):
            problems.append(f'{page}: {described(n)} has no name. Add data-edit="{page}.<name>".')
        if text:
            return
    elif any(field['kind'] == 'text' for field in found):
        if names_inside(n):
            problems.append(f'{page}.{place[0]}: another named place is inside these words, and editing them would remove it.')
        return
    for child in n.elements():
        walk(child, page, section, fields, problems, sections)

def shared_places(tree):
    """The header and footer's names, in every page's own copy of them."""
    return sorted(n.attrs['data-edit'] for n in tree.all if (n.attrs.get('data-edit') or '').startswith('shared.'))

def inventory():
    result, problems, shared = {}, [], {}
    for page,(label, directory, root, definitions) in PAGES.items():
        tree = Tree()
        tree.feed((BASE / directory / 'index.html').read_text())
        names = [n.attrs['data-edit'] or '' for n in tree.all if 'data-edit' in n.attrs]
        for name in sorted(set(names)):
            found = NAME.fullmatch(name)
            if not found or found[1] not in (page, 'shared'):
                problems.append(f'{page}: "{name}" isn\'t a valid name for this page.')
            elif names.count(name) > 1:
                problems.append(f'{page}: "{name}" is used {names.count(name)} times. A repeat needs its own ending, such as "{name}@menu".')
            elif found[3] and name.split('@')[0] not in names:
                problems.append(f'{page}: "{name}" repeats a place that isn\'t on the page.')
        shared[page] = shared_places(tree)
        container = next(n for n in tree.all if matches(n,root))
        fields, counts = [], {id: 0 for id, _ in definitions}
        for node in container.elements():
            walk(node, page, None, fields, problems, counts)
        for id, count in counts.items():
            if count != 1:
                problems.append(f'{page}: section {id} appears {count} times.')
        ids = [f['id'] for f in fields]
        for id in sorted({id for id in ids if ids.count(id) > 1}):
            problems.append(f'{page}: two places would both save as "{id}".')
        sections = [dict(id=id,label=title,selector=f'[data-edit="{page}.section-{id}"]',
                         locked=id in LOCKED or (page,id) in {('account','hero'),('checkout','heading')}) for id in counts for known, title in definitions if known == id]
        title = next(node.text() for node in tree.all if node.tag == 'title')
        description = next(node.attrs['content'] for node in tree.all if node.tag == 'meta' and node.attrs.get('name') == 'description')
        result[page] = dict(label=label,path='/'+(directory+'/' if directory else ''),root=root,seo=dict(title=title,description=description),sections=sections,fields=fields)
    # The product page's sections are drawn by product-page.js, but its header and footer are in its HTML too.
    tree = Tree()
    tree.feed((BASE / 'product' / 'index.html').read_text())
    shared['product'] = shared_places(tree)
    for page, names in shared.items():
        for name in sorted(set(shared['home']) ^ set(names)):
            problems.append(f'{page}: "{name}" is in ' + ('this page\'s header or footer but not the home page\'s.' if name in names else 'the home page\'s header or footer but not this one\'s.'))
    if problems:
        raise SystemExit('Editable places need attention:\n  ' + '\n  '.join(problems))
    return result

if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--check',action='store_true')
    args = parser.parse_args()
    lines = ['// Generated by scripts/consumer-editor-inventory.py from the storefront HTML.',
             'export const assetFiles = '+json.dumps(sorted(p.name for p in ASSETS.iterdir() if p.suffix in ('.svg','.webp')))+';',
             'export const staticPages = {']
    for key, page in inventory().items():
        fields = page.pop('fields')
        lines.append(json.dumps(key)+': {'+json.dumps(page,ensure_ascii=False)[1:-1]+', "fields": [')
        lines.extend(json.dumps(field,ensure_ascii=False) + ',' for field in fields)
        lines.append(']},')
    lines.append('};')
    text = '\n'.join(lines)+'\n'
    target = ASSETS / 'editor-inventory.js'
    if args.check:
        if target.read_text() != text:
            raise SystemExit('Storefront editing inventory is stale. Run python3 scripts/consumer-editor-inventory.py')
    else:
        target.write_text(text)
