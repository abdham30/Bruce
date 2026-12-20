export function element(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'onClick') node.addEventListener('click', value);
    else if (key === 'onChange') node.addEventListener('change', value);
    else if (key === 'onInput') node.addEventListener('input', value);
    else if (key === 'checked' || key === 'selected' || key === 'disabled' || key === 'value') node[key] = value;
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) {
    if (child !== null && child !== undefined && child !== false) node.append(child);
  }
  return node;
}

export const button = (label, onClick, attrs = {}) => element('button', { type: 'button', onClick, ...attrs }, label);
export const h = element;
export const label = (text, input, hint) => h('label', { class: 'field' }, h('span', { class: 'label' }, text), input, hint && h('small', {}, hint));
export const input = (value, attrs = {}) => h('input', { value, ...attrs });
export const textarea = (value, attrs = {}) => h('textarea', attrs, value ?? '');
export function select(options, value, attrs = {}) {
  const node = h('select', attrs, options.map(option => {
    const [key, text] = Array.isArray(option) ? option : [option, option];
    return h('option', { value: key }, text);
  }));
  node.value = value;
  return node;
}
export const check = (text, checked) => {
  const control = input(undefined, { type: 'checkbox', checked });
  return { control, node: h('label', { class: 'check' }, control, text) };
};
export const lineList = value => value.split('\n').map(line => line.trim()).filter(Boolean);
