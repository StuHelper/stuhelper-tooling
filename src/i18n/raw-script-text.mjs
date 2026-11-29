import { parse } from '@babel/parser';
import { NodeTypes, parse as parseVue } from '@vue/compiler-dom';

const browserDialogs = new Set(['alert', 'confirm', 'prompt']);
const messageMethods = new Set(['confirm', 'error', 'info', 'open', 'success', 'warning', 'warn']);
const messageServices = new Set(['message', 'notification', 'toast', 'Modal', 'dialog']);
const displayedProperties = new Set(['alt', 'aria-label', 'content', 'description', 'label', 'message',
  'okText', 'cancelText', 'placeholder', 'title', 'tooltip']);
const renderCalls = new Set(['h', 'createVNode']);
const isText = text => /[A-Za-z]{2}|\p{Script=Han}/u.test(text);

function identifier(node) {
  if (node?.type === 'Identifier') return node.name;
  if (node?.type === 'StringLiteral') return node.value;
}

function visibleValues(node, mode, report) {
  if (node?.type === 'StringLiteral') {
    if (isText(node.value)) report(node, node.value);
  } else if (node?.type === 'TemplateLiteral') {
    const value = node.quasis.map(part => part.value.cooked).join(' ');
    if (isText(value)) report(node, value.trim());
  } else if (node?.type === 'ConditionalExpression') {
    visibleValues(node.consequent, mode, report);
    visibleValues(node.alternate, mode, report);
  } else if (node?.type === 'LogicalExpression' && node.operator !== '&&') {
    visibleValues(node.left, mode, report);
    visibleValues(node.right, mode, report);
  } else if (node?.type === 'LogicalExpression' && node.operator === '&&') {
    visibleValues(node.right, mode, report);
  } else if (node?.type === 'ObjectExpression' && mode === 'props') {
    for (const prop of node.properties) {
      if (prop.type === 'ObjectProperty' && displayedProperties.has(identifier(prop.key))) {
        visibleValues(prop.value, 'text', report);
      }
    }
  } else if (node?.type === 'ArrayExpression') {
    for (const entry of node.elements) visibleValues(entry, mode, report);
  }
}

function inspect(node, report) {
  if (!node?.type) return;
  if (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') {
    const { arguments: args, callee } = node;
    if (browserDialogs.has(identifier(callee))) visibleValues(args[0], 'text', report);
    if (renderCalls.has(identifier(callee))) {
      visibleValues(args[1], 'props', report);
      visibleValues(args[2], 'text', report);
    }
    if (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') {
      const receiver = identifier(callee.object);
      const method = identifier(callee.property);
      if (receiver === 'window' && browserDialogs.has(method)) visibleValues(args[0], 'text', report);
      if (messageServices.has(receiver) && messageMethods.has(method)) visibleValues(args[0], 'props', report);
    }
  }
  for (const part of Object.values(node)) {
    if (Array.isArray(part)) {
      for (const child of part) inspect(child, report);
    } else {
      inspect(part, report);
    }
  }
}

export function findRawScriptText(source, { isVue = false } = {}) {
  const scripts = isVue
    ? parseVue(source, { parseMode: 'sfc' }).children
        .filter(node => node.type === NodeTypes.ELEMENT && node.tag === 'script')
        .flatMap(node => node.children.map(child => child.loc))
        .map(loc => ({ text: loc.source, lineOffset: loc.start.line - 1 }))
    : [{ text: source, lineOffset: 0 }];
  const findings = [];
  for (const { text, lineOffset } of scripts) {
    const tree = parse(text, { sourceType: 'unambiguous', plugins: ['typescript', 'decorators-legacy'], allowReturnOutsideFunction: true });
    inspect(tree, (node, value) => findings.push({ line: node.loc.start.line + lineOffset, value }));
  }
  return findings;
}
