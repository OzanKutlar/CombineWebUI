/**
 * DOM helpers shared by the Settings dialog's panels.
 *
 * Moved out of settings.js so a panel in its own module (creditSettings.js)
 * builds controls the same way without importing settings.js back.
 */

let fieldIdCounter = 0;

/** A unique id for a settings control, so its <label for> can point at it. */
export function nextFieldId() {
    fieldIdCounter += 1;
    return 'settings-field-' + fieldIdCounter;
}

export function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (typeof text === 'string') node.textContent = text;
    return node;
}

export function icon(name) {
    const node = document.createElement('i');
    node.setAttribute('data-lucide', name);
    return node;
}

export function refreshIcons(root) {
    try {
        if (root) lucide.createIcons({ root });
        else lucide.createIcons();
    } catch (e) {
        console.warn('Failed to render settings icons', e);
    }
}

export function buildInput(value, options) {
    const opts = options || {};
    const multiline = opts.multiline === true;
    const input = el(multiline ? 'textarea' : 'input', 'form-input' + (opts.mono ? ' form-input-mono' : ''));
    if (!multiline) input.type = opts.type || 'text';
    if (opts.placeholder) input.placeholder = opts.placeholder;
    ['min', 'max', 'step'].forEach(attr => {
        if (opts[attr] !== undefined) input.setAttribute(attr, String(opts[attr]));
    });
    input.value = (value === undefined || value === null) ? '' : String(value);
    input.spellcheck = false;
    input.setAttribute('autocomplete', opts.type === 'password' ? 'new-password' : 'off');
    if (typeof opts.onInput === 'function') {
        input.addEventListener('input', () => opts.onInput(input.value, input));
    }
    return input;
}

/**
 * A labelled field. The label is a real <label for> when the control holds an
 * input, and plain text otherwise, so clicking a caption never activates the
 * first button of a segmented control.
 */
export function buildField(labelText, control, options) {
    const opts = options || {};
    const field = el('div', 'form-field' + (opts.wide ? ' form-field-wide' : ''));
    const target = control.matches('input, textarea, select')
        ? control
        : control.querySelector('input, textarea, select');

    let label;
    if (target) {
        if (!target.id) target.id = nextFieldId();
        label = el('label', 'form-label', labelText);
        label.htmlFor = target.id;
    } else {
        label = el('span', 'form-label', labelText);
    }

    field.append(label, control);
    if (opts.hint) field.appendChild(el('span', 'form-hint', opts.hint));
    return field;
}

export function buildSwitch(labelText, checked, onChange, title) {
    const wrap = el('label', 'switch');
    if (title) wrap.title = title;
    const input = el('input', 'switch-input');
    input.type = 'checkbox';
    input.checked = checked === true;
    input.addEventListener('change', () => onChange(input.checked));
    wrap.append(input, el('span', 'switch-track'));
    if (labelText) wrap.appendChild(el('span', 'switch-label', labelText));
    // Keeps a click on the switch from also toggling the card it sits in.
    wrap.addEventListener('click', (e) => e.stopPropagation());
    return wrap;
}

export function buildEmptyState(iconName, title, text) {
    const box = el('div', 'ep-empty');
    box.append(icon(iconName), el('p', 'ep-empty-title', title), el('p', 'form-hint', text));
    return box;
}
