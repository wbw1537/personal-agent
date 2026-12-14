import { effect, getValue, peekValue } from '@a2ui/web_core/reactivity';
import { isComponentNode, NodeResolver, ResolvedBinding, WritableBinding,
  type ComponentNode, type NodeProps, type ResolveA2uiProps } from '@a2ui/web_core/resolution';
import { sanitizeMediaUrl } from '@a2ui/web_core/universal';
import { renderMarkdownToFragment } from './markdown-dom.ts';
import type { A2uiSurfaceModel } from './store.ts';

const tagName = 'hv-a2ui-surface';
type Theme = 'console' | 'homeview';
type InputValue = string | number | boolean | string[];
type Props = NodeProps & {
  isValid?: boolean;
  validationErrors?: string[];
  '@accessibility'?: ResolveA2uiProps<unknown>['@accessibility'];
};
type View = {
  element: HTMLElement;
  update: (props: Props) => void;
  accessible?: HTMLElement;
};
type Children = (parent: HTMLElement, refs: unknown) => void;

// NodeResolver supplies dynamic snapshots and keeps child references as live nodes.
function readBinding(value: unknown): unknown {
  if (value instanceof ResolvedBinding) return value.value;
  if (Array.isArray(value)) return value.map(readBinding);
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype && !isComponentNode(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, readBinding(item)]));
  }
  return value;
}

function setValue(node: ComponentNode, value: InputValue) {
  const binding = peekValue(node.props).value;
  if (binding instanceof WritableBinding) binding.set(value);
}

function string(value: unknown) {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

function attribute(element: Element, name: string, value?: string) {
  if (value === undefined || value === '') element.removeAttribute(name);
  else if (element.getAttribute(name) !== value) element.setAttribute(name, value);
}

function text(element: HTMLElement, value: unknown) {
  const next = string(value);
  if (element.textContent !== next) element.textContent = next;
}

function inputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  // Avoid resetting the caret on local edits, or resetting an incomplete number.
  if (input.value !== value) input.value = value;
}

function childNodes(refs: unknown) {
  return (Array.isArray(refs) ? refs : [refs]).filter(isComponentNode);
}

/** Keep existing children mounted when their position and identity are unchanged. */
function reconcile(parent: HTMLElement, wanted: HTMLElement[]) {
  const remaining = new Set(wanted);
  for (const child of Array.from(parent.children)) {
    if (!remaining.has(child as HTMLElement)) child.remove();
  }
  let cursor = parent.firstElementChild;
  for (const child of wanted) {
    if (child === cursor) cursor = cursor.nextElementSibling;
    else parent.insertBefore(child, cursor);
  }
}

function safeMedia(value: unknown) {
  const url = sanitizeMediaUrl(value);
  if (!url) return;
  const { protocol } = new URL(url, 'https://example.invalid/');
  if (protocol === 'https:' || protocol === 'http:') return url;
}

function button(doc: Document, className: string) {
  const element = doc.createElement('button');
  element.type = 'button';
  element.className = className;
  return element;
}

function accessibility(element: HTMLElement, target: HTMLElement, props: Props) {
  const a11y = props['@accessibility'];
  element.hidden = a11y?.hidden === true;
  attribute(target, 'aria-label', a11y?.label);
  attribute(target, 'aria-description', a11y?.description);
  attribute(target, 'aria-live', a11y?.live);
  if (typeof props.weight === 'number' && Number.isFinite(props.weight) && props.weight >= 0) {
    element.style.flex = String(props.weight);
  } else if (element.style.flex) {
    element.style.removeProperty('flex');
    if (!element.style.length) element.removeAttribute('style');
  }
}

function validation(doc: Document, node: ComponentNode, element: HTMLElement) {
  const errors = doc.createElement('div');
  errors.className = 'hv-errors';
  errors.id = node.id + '-errors';
  errors.setAttribute('aria-live', 'polite');
  element.append(errors);
  return (target: HTMLElement, props: Props) => {
    const invalid = props.isValid === false;
    attribute(target, 'aria-invalid', invalid ? 'true' : undefined);
    const message = props.validationErrors?.join('\n') ?? '';
    attribute(target, 'aria-describedby', message ? errors.id : undefined);
    text(errors, message);
    errors.hidden = !message;
  };
}

const alignment = new Map([['start', 'start'], ['center', 'center'], ['end', 'end'], ['stretch', 'stretch']]);
const justification = new Map([...alignment, ['spaceAround', 'around'], ['spaceBetween', 'between'], ['spaceEvenly', 'evenly']]);
const imageFits = new Map([['contain', 'contain'], ['cover', 'cover'], ['fill', 'fill'], ['none', 'none'], ['scaleDown', 'scale-down']]);
const imageSizes = new Set(['icon', 'avatar', 'smallFeature', 'mediumFeature', 'largeFeature', 'header']);

function textView(doc: Document, asButtonLabel: boolean): View {
  const element = doc.createElement(asButtonLabel ? 'span' : 'div');
  let previous: string | undefined;
  return {
    element,
    update(props) {
      element.className = props.variant === 'caption' ? 'hv-text hv-caption' : 'hv-text';
      const value = string(props.text);
      if (value === previous) return;
      previous = value;
      const fragment = renderMarkdownToFragment(value, doc);
      element.replaceChildren(asButtonLabel ? fragment.textContent ?? '' : fragment);
    },
  };
}

const glyphs = new Map([
  ['add', '+'], ['arrowBack', '←'], ['arrowForward', '→'], ['check', '✓'],
  ['close', '×'], ['error', '!'], ['favorite', '♥'], ['favoriteOff', '♡'], ['help', '?'],
  ['info', 'ⓘ'], ['pause', 'Ⅱ'], ['play', '▶'], ['refresh', '↻'], ['search', '⌕'],
  ['star', '★'], ['starOff', '☆'], ['stop', '■'], ['warning', '⚠'],
]);

function icon(doc: Document): View {
  const element = doc.createElement('span');
  element.className = 'hv-icon';
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(ns, 'svg');
  const path = doc.createElementNS(ns, 'path');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.append(path);
  const label = doc.createElement('span');
  return {
    element,
    update(props) {
      const name = string(props.name);
      const svgPath = (props.name as { svgPath?: unknown } | undefined)?.svgPath;
      if (typeof svgPath === 'string' && /^[\s,MmZzLlHhVvCcSsQqTtAaEe0-9.+-]+$/.test(svgPath)) {
        attribute(path, 'd', svgPath);
        element.replaceChildren(svg);
      } else {
        const glyph = glyphs.get(name);
        const words = name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
        label.className = glyph ? 'hv-sr-only' : '';
        text(label, words);
        element.replaceChildren(glyph ?? '', label);
      }
    },
  };
}

function media(doc: Document, type: 'Image' | 'Video' | 'AudioPlayer'): View {
  const tag = type === 'Image' ? 'img' : type === 'Video' ? 'video' : 'audio';
  const element = doc.createElement(tag);
  element.className = 'hv-media';
  if (tag !== 'img') {
    const player = element as HTMLMediaElement;
    player.controls = true;
    player.preload = 'none';
  }
  return {
    element,
    update(props) {
      const source = safeMedia(props.url);
      attribute(element, 'src', source);
      element.classList.toggle('hv-unavailable-media', !source);
      if (tag === 'img') {
        (element as HTMLImageElement).alt = props['@accessibility']?.label ?? string(props.description);
        const size = string(props.variant);
        element.className = 'hv-media hv-image-' + (imageSizes.has(size) ? size : 'mediumFeature')
          + ' hv-fit-' + (imageFits.get(string(props.fit)) ?? 'fill');
        element.classList.toggle('hv-unavailable-media', !source);
      } else if (tag === 'video') attribute(element, 'poster', source ? safeMedia(props.posterUrl) : undefined);
      else if (!props['@accessibility']?.description) attribute(element, 'aria-description', string(props.description));
    },
  };
}

function dateValue(value: unknown, type: string) {
  const match = /^(?:(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?|(\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))/.exec(string(value));
  if (!match) return '';
  const [, date, time, timeOnly] = match;
  if (type === 'date') return date ?? '';
  if (type === 'time') return time ?? timeOnly ?? '';
  return date && time ? date + 'T' + time : '';
}

const dateLabels: Record<string, string> = { date: 'Date', time: 'Time', 'datetime-local': 'Date and time' };

function field(doc: Document, node: ComponentNode): View {
  const element = doc.createElement('div');
  element.className = 'hv-field';
  const label = doc.createElement('label');
  const output = doc.createElement('output');
  const controls = doc.createElement('div');
  controls.className = 'hv-controls';
  element.append(label, controls);
  const validate = validation(doc, node, element);
  let control: HTMLInputElement | HTMLTextAreaElement | undefined;
  let kind: string | undefined;
  const checkbox = node.type === 'CheckBox';
  const slider = node.type === 'Slider';
  const datetime = node.type === 'DateTimeInput';
  const id = node.id + '-input';
  label.htmlFor = id;
  output.htmlFor.value = id;
  if (checkbox) element.classList.add('hv-check-field');
  if (slider) {
    element.classList.add('hv-slider-field');
    controls.append(output);
  }
  function mount(type: string) {
    const input = type === 'textarea' ? doc.createElement('textarea') : doc.createElement('input');
    if (input.localName === 'input') (input as HTMLInputElement).type = type;
    input.id = id;
    input.addEventListener(checkbox || datetime ? 'change' : 'input', () => {
      const native = input as HTMLInputElement;
      if (slider) text(output, native.value);
      setValue(node, checkbox ? native.checked : slider ? native.valueAsNumber : input.value);
    });
    control?.remove();
    controls.prepend(input);
    control = input;
    kind = type;
    return input;
  }
  return {
    element,
    update(props) {
      const type = checkbox ? 'checkbox' : slider ? 'range' : datetime
        ? props.enableTime ? props.enableDate ? 'datetime-local' : 'time' : 'date'
        : props.variant === 'longText' ? 'textarea' : props.variant === 'obscured' ? 'password'
          : props.variant === 'number' || props.variant === 'date' ? props.variant : 'text';
      const input = control && kind === type ? control : mount(type);
      const native = input as HTMLInputElement;
      accessibility(element, input, props);
      label.hidden = !string(props.label);
      text(label, props.label);
      const fallback = slider ? 'Value' : datetime ? dateLabels[type] : undefined;
      attribute(input, 'aria-label', props['@accessibility']?.label ?? (label.hidden ? fallback : undefined));
      if (checkbox) native.checked = props.value === true;
      else if (slider) {
        const min = Number(props.min ?? 0);
        const max = Number(props.max ?? 100);
        native.min = String(min);
        native.max = String(max);
        native.step = typeof props.steps === 'number' && props.steps > 0 && max > min
          ? String((max - min) / props.steps) : 'any';
        inputValue(input, string(props.value));
        text(output, native.value);
      } else if (datetime) {
        native.min = dateValue(props.min, type);
        native.max = dateValue(props.max, type);
        inputValue(input, dateValue(props.value, type));
        element.hidden ||= props.enableDate === false && !props.enableTime;
      } else {
        input.placeholder = string(props.placeholder);
        inputValue(input, string(props.value));
      }
      validate(input, props);
    },
  };
}

function choicePicker(doc: Document, node: ComponentNode): View {
  const element = doc.createElement('fieldset');
  element.className = 'hv-choice-field';
  const legend = doc.createElement('legend');
  const search = doc.createElement('input');
  search.type = 'search';
  search.placeholder = 'Filter options';
  search.setAttribute('aria-label', 'Filter options');
  const list = doc.createElement('div');
  list.className = 'hv-choice-list';
  element.append(legend, search, list);
  const validate = validation(doc, node, element);
  const options: { label: HTMLLabelElement; control: HTMLInputElement; name: HTMLSpanElement }[] = [];
  const filter = () => {
    const query = search.hidden ? '' : search.value.trim().toLocaleLowerCase();
    for (const { label, name } of options) label.hidden = !(name.textContent ?? '').toLocaleLowerCase().includes(query);
  };
  search.addEventListener('input', filter);
  return {
    element,
    update(props) {
      text(legend, props.label);
      legend.hidden = !string(props.label);
      search.hidden = !props.filterable;
      list.classList.toggle('hv-chips', props.displayStyle === 'chips');
      const multiple = props.variant === 'multipleSelection';
      const selected = Array.isArray(props.value) ? props.value : [];
      const choices = Array.isArray(props.options) ? props.options as { label?: unknown; value?: unknown }[] : [];
      options.length = Math.min(options.length, choices.length);
      choices.forEach((choice, index) => {
        if (!options[index]) {
          const label = doc.createElement('label');
          const control = doc.createElement('input');
          const name = doc.createElement('span');
          control.name = node.id + '-choices';
          control.addEventListener('change', () => {
            const current = readBinding(peekValue(node.props).value);
            const value = control.value;
            const selected = Array.isArray(current) ? current.filter((item): item is string => typeof item === 'string') : [];
            setValue(node, control.type === 'radio' ? [value]
              : control.checked ? [...new Set([...selected, value])] : selected.filter(item => item !== value));
          });
          label.append(control, name);
          options[index] = { label, control, name };
        }
        const { control, name } = options[index];
        control.type = multiple ? 'checkbox' : 'radio';
        control.value = string(choice.value);
        control.checked = selected.includes(control.value);
        text(name, choice.label);
      });
      reconcile(list, options.map(option => option.label));
      filter();
      validate(element, props);
    },
  };
}

function tabs(doc: Document, node: ComponentNode, children: Children): View {
  const element = doc.createElement('div');
  const strip = doc.createElement('div');
  strip.className = 'hv-tab-strip';
  strip.setAttribute('role', 'tablist');
  strip.setAttribute('aria-label', 'Tabs');
  const panels = doc.createElement('div');
  element.append(strip, panels);
  let active = 0;
  const views: { tab: HTMLButtonElement; panel: HTMLDivElement }[] = [];
  function select(index: number, focus = false) {
    active = index;
    views.forEach(({ tab, panel }, i) => {
      const selected = i === active;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      panel.hidden = !selected;
    });
    if (focus) views[active]?.tab.focus();
  }
  strip.addEventListener('keydown', event => {
    const count = views.length;
    if (!count || !views.some(({ tab }) => tab === event.target)) return;
    const next = event.key === 'ArrowRight' ? (active + 1) % count
      : event.key === 'ArrowLeft' ? (active + count - 1) % count
        : event.key === 'Home' ? 0 : event.key === 'End' ? count - 1 : undefined;
    if (next === undefined) return;
    event.preventDefault();
    select(next, true);
  });
  return {
    element,
    update(props) {
      const definitions = Array.isArray(props.tabs) ? props.tabs as { title?: unknown; child?: unknown }[] : [];
      views.length = Math.min(views.length, definitions.length);
      definitions.forEach(({ title, child }, i) => {
        if (!views[i]) {
          const tab = button(doc, 'hv-tab');
          const panel = doc.createElement('div');
          panel.className = 'hv-tab-panel';
          panel.tabIndex = 0;
          tab.id = node.id + '-tab-' + i;
          panel.id = node.id + '-panel-' + i;
          tab.setAttribute('role', 'tab');
          tab.setAttribute('aria-controls', panel.id);
          tab.addEventListener('click', () => select(i));
          panel.setAttribute('role', 'tabpanel');
          panel.setAttribute('aria-labelledby', tab.id);
          views[i] = { tab, panel };
        }
        const { tab, panel } = views[i];
        text(tab, title);
        children(panel, child);
      });
      reconcile(strip, views.map(({ tab }) => tab));
      reconcile(panels, views.map(({ panel }) => panel));
      select(Math.max(0, Math.min(active, views.length - 1)));
    },
  };
}

function modal(doc: Document, children: Children): View {
  const element = doc.createElement('div');
  const trigger = doc.createElement('div');
  const dialog = doc.createElement('dialog');
  const content = doc.createElement('div');
  const close = button(doc, 'hv-button hv-borderless hv-dialog-close');
  close.textContent = '×';
  close.setAttribute('aria-label', 'Close');
  dialog.className = 'hv-dialog';
  dialog.append(close, content);
  close.addEventListener('click', () => dialog.close());
  trigger.addEventListener('click', () => { if (!dialog.open) dialog.showModal(); });
  trigger.addEventListener('keydown', event => {
    if (event.target === trigger && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      trigger.click();
    }
  });
  element.append(trigger, dialog);
  return {
    element,
    accessible: dialog,
    update(props) {
      children(trigger, props.trigger);
      const nativeTrigger = trigger.querySelector('button, a[href], input, select, textarea, [tabindex]');
      attribute(nativeTrigger ?? trigger, 'aria-haspopup', 'dialog');
      attribute(trigger, 'role', nativeTrigger ? undefined : 'button');
      attribute(trigger, 'tabindex', nativeTrigger ? undefined : '0');
      attribute(dialog, 'aria-label', props['@accessibility']?.label ?? 'Details');
      children(content, props.content);
    },
  };
}

class SurfaceRenderer {
  private readonly host: HTMLElement;
  private readonly resolver: NodeResolver;
  private readonly stop: () => void;
  private readonly views = new Map<ComponentNode, HTMLElement>();

  constructor(host: HTMLElement, surface: A2uiSurfaceModel) {
    this.host = host;
    this.resolver = new NodeResolver(surface);
    this.stop = effect(() => this.children(host, getValue(this.resolver.rootNode)));
  }

  dispose() {
    this.stop();
    this.resolver.dispose();
    this.host.replaceChildren();
  }

  private children: Children = (parent, refs) => {
    const nodes = childNodes(refs).filter(node => !node.isPlaceholder && !node.disposed);
    reconcile(parent, nodes.map(node => this.element(node, parent.localName === 'button')));
  };

  private element(node: ComponentNode, asButtonLabel: boolean): HTMLElement {
    const existing = this.views.get(node);
    if (existing) return existing;
    const view = this.createView(node, asButtonLabel);
    this.views.set(node, view.element);
    const stop = effect(() => {
      const props = readBinding(getValue(node.props)) as Props;
      if (!['TextField', 'CheckBox', 'Slider', 'DateTimeInput'].includes(node.type)) {
        accessibility(view.element, view.accessible ?? view.element, props);
      }
      view.update(props);
    });
    node.addCleanup(() => {
      stop();
      this.views.delete(node);
      view.element.remove();
    });
    return view.element;
  }

  private createView(node: ComponentNode, asButtonLabel: boolean): View {
    const doc = this.host.ownerDocument;
    switch (node.type) {
      case 'Text': return textView(doc, asButtonLabel);
      case 'Icon': return icon(doc);
      case 'Image': case 'Video': case 'AudioPlayer': return media(doc, node.type);
      case 'TextField': case 'CheckBox': case 'Slider': case 'DateTimeInput': return field(doc, node);
      case 'ChoicePicker': return choicePicker(doc, node);
      case 'Tabs': return tabs(doc, node, this.children);
      case 'Modal': return modal(doc, this.children);
      case 'Button': {
        const element = button(doc, 'hv-button');
        const wrapper = doc.createElement('div');
        wrapper.className = 'hv-action';
        wrapper.append(element);
        const validate = validation(doc, node, wrapper);
        element.addEventListener('click', () => {
          const { action, isValid } = peekValue(node.props) as Props;
          if (typeof action === 'function' && isValid !== false) void action();
        });
        return {
          element: wrapper,
          accessible: element,
          update: props => {
            element.className = 'hv-button' + (props.variant === 'primary' ? ' hv-primary'
              : props.variant === 'borderless' ? ' hv-borderless' : '');
            element.disabled = props.isValid === false || typeof props.action !== 'function';
            this.children(element, props.child);
            validate(element, props);
          },
        };
      }
      case 'Column': case 'Row': case 'List': {
        const layout = doc.createElement(node.type === 'List' ? 'ul' : 'div');
        const items = new Map<ComponentNode, HTMLLIElement>();
        if (node.type === 'List') layout.setAttribute('role', 'list');
        return {
          element: layout,
          update: props => {
            const horizontal = node.type === 'Row' || props.direction === 'horizontal';
            layout.className = 'hv-layout ' + (horizontal ? 'hv-row' : 'hv-column')
              + (node.type === 'List' ? ' hv-list' : '')
              + ' hv-align-items-' + (alignment.get(string(props.align)) ?? 'stretch')
              + ' hv-justify-' + (justification.get(string(props.justify)) ?? 'start');
            if (node.type !== 'List') {
              this.children(layout, props.children);
              return;
            }
            const rows = childNodes(props.children).filter(child => !child.isPlaceholder && !child.disposed).map(child => {
              let item = items.get(child);
              if (!item) {
                const created = doc.createElement('li');
                items.set(child, created);
                child.addCleanup(() => { items.delete(child); created.remove(); });
                item = created;
              }
              this.children(item, child);
              return item;
            });
            reconcile(layout, rows);
          },
        };
      }
      case 'Card': {
        const element = doc.createElement('div');
        element.className = 'hv-card';
        return { element, update: props => this.children(element, props.child) };
      }
      case 'Divider': {
        const element = doc.createElement('hr');
        return { element, update: props => {
          const vertical = props.axis === 'vertical';
          element.className = vertical ? 'hv-divider hv-vertical' : 'hv-divider';
          element.setAttribute('aria-orientation', vertical ? 'vertical' : 'horizontal');
        } };
      }
      default: return { element: doc.createElement('div'), update() {} };
    }
  }
}

// Allow the shared entry point to be imported by Node and SSR code.
const HTMLElementBase = globalThis.HTMLElement ?? class {} as typeof HTMLElement;

export class HvA2uiSurfaceElement extends HTMLElementBase {
  private model: A2uiSurfaceModel | null = null;
  private renderer?: SurfaceRenderer;

  get surface() { return this.model; }
  set surface(surface: A2uiSurfaceModel | null) {
    if (surface === this.model) return;
    this.disconnectedCallback();
    this.model = surface;
    if (this.isConnected) this.connectedCallback();
  }

  get theme(): Theme { return this.dataset.theme === 'homeview' ? 'homeview' : 'console'; }
  set theme(theme: Theme) { this.dataset.theme = theme; }

  connectedCallback() {
    // Recover a model assigned before customElements.define upgraded the element.
    if (Object.hasOwn(this, 'surface')) {
      const surface = this.surface;
      delete (this as Partial<HvA2uiSurfaceElement>).surface;
      this.surface = surface;
    }
    if (!this.hasAttribute('data-theme')) this.theme = 'console';
    if (this.model && !this.renderer) this.renderer = new SurfaceRenderer(this, this.model);
  }

  disconnectedCallback() {
    this.renderer?.dispose();
    this.renderer = undefined;
  }
}

export function registerA2uiSurfaceElement() {
  const registry = globalThis.customElements;
  if (registry && !registry.get(tagName)) registry.define(tagName, HvA2uiSurfaceElement);
}

declare global {
  interface HTMLElementTagNameMap {
    'hv-a2ui-surface': HvA2uiSurfaceElement;
  }
}
