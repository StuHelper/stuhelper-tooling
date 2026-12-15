import { parse, parseExpression } from '@babel/parser';
import { NodeTypes, parse as parseVue } from '@vue/compiler-dom';

const browserDialogs = new Set(['alert', 'confirm', 'prompt']);
const messageMethods = new Set(['confirm', 'error', 'info', 'open', 'success', 'warning', 'warn']);
const messageServices = new Set(['message', 'notification', 'toast', 'Modal', 'dialog']);
const displayedProperties = new Set(['alt', 'aria-label', 'content', 'description', 'label', 'message',
  'okText', 'cancelText', 'placeholder', 'title', 'tooltip', 'itemList', 'text']);
const wxDialogs = new Set(['showToast', 'showModal', 'showLoading', 'showActionSheet']);
const renderCalls = new Set(['h', 'createVNode']);
const isText = text => /\p{L}/u.test(text);
const hasHan = text => /\p{Script=Han}/u.test(text);
const parserOptions = { sourceType: 'unambiguous', plugins: ['typescript', 'decorators-legacy'], allowReturnOutsideFunction: true };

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
  if (node.type === 'ObjectProperty' || node.type === 'VariableDeclarator') {
    if (displayedProperties.has(identifier(node.key ?? node.id))) {
      visibleValues(node.value ?? node.init, 'text', (literal, value) => {
        if (hasHan(value)) report(literal, value);
      });
    }
  }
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
      if (receiver === 'wx' && wxDialogs.has(method)) visibleValues(args[0], 'props', report);
      if (messageServices.has(receiver) && messageMethods.has(method)) visibleValues(args[0], 'props', report);
    }
  }
}

function walk(node, visit) {
  if (!node?.type) return;
  visit(node);
  for (const part of Object.values(node)) {
    if (Array.isArray(part)) {
      for (const child of part) walk(child, visit);
    } else walk(part, visit);
  }
}

function inspectTemplate(node, findings, isWxml = false) {
  const check = (value, line) => {
    if (hasHan(value)) findings.push({ line, value });
  };
  const expression = ({ content, loc }, statements = false) => {
    if (isWxml) return check(content, loc.start.line);
    if (!hasHan(content) && !content.includes('\\u')) return;
    const tree = statements ? parse(content, parserOptions) : parseExpression(content, parserOptions);
    walk(tree, part => {
      if (part.type === 'StringLiteral') check(part.value, loc.start.line + part.loc.start.line - 1);
      if (part.type === 'TemplateElement') check(part.value.cooked, loc.start.line + part.loc.start.line - 1);
    });
  };
  if (node.type === NodeTypes.TEXT) check(node.content, node.loc.start.line);
  if (node.type === NodeTypes.INTERPOLATION) expression(node.content);
  for (const prop of node.props ?? []) {
    if (prop.type === NodeTypes.ATTRIBUTE && prop.value) check(prop.value.content, prop.value.loc.start.line);
    if (prop.type === NodeTypes.DIRECTIVE && prop.exp) expression(prop.exp, prop.name === 'on');
  }
  for (const child of node.children ?? []) inspectTemplate(child, findings, isWxml);
}

export function findRawScriptText(source, { isVue = false, isWxml = false } = {}) {
  const findings = [];
  if (isWxml) {
    inspectTemplate(parseVue(source), findings, true);
    return findings;
  }
  const blocks = isVue ? parseVue(source, { parseMode: 'sfc' }).children : [];
  const scripts = isVue ? [] : [{ text: source, lineOffset: 0 }];
  for (const block of blocks) {
    if (block.tag === 'template') inspectTemplate(block, findings);
    if (block.tag === 'script') {
      for (const { loc } of block.children) scripts.push({ text: loc.source, lineOffset: loc.start.line - 1 });
    }
  }
  for (const { text, lineOffset } of scripts) {
    const tree = parse(text, parserOptions);
    const literals = new Map();
    const report = (node, value) => literals.set(node, value);
    walk(tree, node => inspect(node, report));
    for (const [node, value] of literals) findings.push({ line: node.loc.start.line + lineOffset, value });
  }
  return findings;
}
