//go:build ignore

package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"go/ast"
	"go/constant"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

var (
	// Match genuine SQL literals including "SELECT 1" / "SELECT now()", while avoiding English prose.
	rawSelectRe  = regexp.MustCompile(`(?is)\bSELECT\s+(?:(?:\d+|true|false|null|\$\d+|current_timestamp)\b|now\s*\(\s*\)|\*(?:\s+FROM\b)?|(?:DISTINCT\s+)?(?:[a-zA-Z0-9_.*()"',:\[\]]+(?:\s+(?:AS\s+)?[a-zA-Z0-9_"]+)?(?:\s*,\s*[a-zA-Z0-9_.*()"',:\[\]]+(?:\s+(?:AS\s+)?[a-zA-Z0-9_"]+)?)*)\s+FROM\s+([a-zA-Z0-9_."]+))`)
	rawOtherSQL  = regexp.MustCompile(`(?is)\b(?:INSERT\s+INTO\s+[a-zA-Z0-9_."]+|UPDATE\s+[a-zA-Z0-9_."]+\s+SET\b|DELETE\s+FROM\s+[a-zA-Z0-9_."]+|CREATE\s+(?:TABLE|INDEX|UNIQUE\s+INDEX|SCHEMA|FUNCTION)\b|ALTER\s+TABLE\s+[a-zA-Z0-9_."]+|DROP\s+TABLE\b)`)
	sprintfSQLRe = regexp.MustCompile(`(?is)\b(?:SELECT|INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE|ORDER\s+BY|WHERE\s+)\b`)
	proseFromSet = map[string]bool{
		"the": true, "a": true, "an": true, "this": true, "that": true,
		"your": true, "our": true, "its": true, "any": true, "each": true,
		"all": true, "one": true, "some": true, "my": true, "his": true,
		"her": true, "their": true, "drop-down": true, "dropdown": true,
	}
	ignoredGoDirs = map[string]bool{
		".git": true, "node_modules": true, "dist": true, ".tools": true,
		"test-results": true, "playwright-report": true, "vendor": true,
	}
	forbiddenOutboxIdents = map[string]bool{
		"OutboxReader":              true,
		"PendingOutbox":             true,
		"ConfirmOutbox":             true,
		"ConfirmOutboxByEnvelopeID": true,
		"ListPendingOutbox":         true,
	}
	legacyOutboxNotifyRe = regexp.MustCompile(`(?i)(?:\bpg_notify\s*\(\s*'[^']*_outbox'|\bNOTIFY\s+"?[a-zA-Z0-9_]*_outbox\b)`)
)

type output struct {
	Errors                []string `json:"errors"`
	ImportsPlatformOutbox bool     `json:"imports_platform_outbox"`
	UsesPlatformCache     bool     `json:"uses_platform_cache"`
	UsesOutboxRelayBatch  bool     `json:"uses_outbox_relay_batch"`
}

func matchesRawSQL(s string) bool {
	if rawOtherSQL.MatchString(s) {
		return true
	}
	m := rawSelectRe.FindStringSubmatch(s)
	if m == nil {
		return false
	}
	// Only filter unquoted English prose targets like "Select a value from the ..."; quoted `"the"` is a valid SQL table.
	if len(m) > 1 && m[1] != "" && !strings.HasPrefix(m[1], `"`) {
		if proseFromSet[strings.ToLower(m[1])] {
			return false
		}
	}
	return true
}

func readModulePath(root string) string {
	b, err := os.ReadFile(filepath.Join(root, "go.mod"))
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(b), "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "//") {
			continue
		}
		if strings.HasPrefix(line, "module ") || strings.HasPrefix(line, "module\t") {
			rest := strings.TrimSpace(strings.TrimPrefix(line, "module"))
			if idx := strings.Index(rest, "//"); idx >= 0 {
				rest = strings.TrimSpace(rest[:idx])
			}
			if u, err := strconv.Unquote(rest); err == nil {
				return u
			}
			fields := strings.Fields(rest)
			if len(fields) >= 1 {
				if u, err := strconv.Unquote(fields[0]); err == nil {
					return u
				}
				return fields[0]
			}
		}
	}
	return ""
}

func isProdGo(rel string) bool {
	if !strings.HasSuffix(rel, ".go") {
		return false
	}
	if strings.HasSuffix(rel, "_test.go") || strings.HasSuffix(rel, ".gen.go") || strings.HasSuffix(rel, ".sql.go") {
		return false
	}
	return true
}

func importLocalName(spec *ast.ImportSpec, pathVal string) string {
	if spec.Name != nil {
		return spec.Name.Name
	}
	idx := strings.LastIndex(pathVal, "/")
	if idx >= 0 {
		return pathVal[idx+1:]
	}
	return pathVal
}

func evalStringExpr(expr ast.Expr, consts map[string]string) (string, bool) {
	switch e := expr.(type) {
	case *ast.BasicLit:
		if e.Kind != token.STRING {
			return "", false
		}
		v := constant.MakeFromLiteral(e.Value, token.STRING, 0)
		if v.Kind() == constant.String {
			return constant.StringVal(v), true
		}
		s, err := strconv.Unquote(e.Value)
		return s, err == nil
	case *ast.Ident:
		s, ok := consts[e.Name]
		return s, ok
	case *ast.ParenExpr:
		return evalStringExpr(e.X, consts)
	case *ast.BinaryExpr:
		if e.Op != token.ADD {
			return "", false
		}
		l, lok := evalStringExpr(e.X, consts)
		r, rok := evalStringExpr(e.Y, consts)
		if lok && rok {
			return l + r, true
		}
		return "", false
	default:
		return "", false
	}
}

// flattenStringConcat joins string literals/constants across `+` chains, substituting runtime
// operands with a placeholder token so `"SELECT " + col + " FROM schools"` is detected.
func flattenStringConcat(expr ast.Expr, consts map[string]string) (string, bool) {
	if s, ok := evalStringExpr(expr, consts); ok {
		return s, true
	}
	bin, ok := expr.(*ast.BinaryExpr)
	if !ok || bin.Op != token.ADD {
		return "", false
	}
	var parts []string
	hasString := false
	var collect func(e ast.Expr)
	collect = func(e ast.Expr) {
		if b, isBin := e.(*ast.BinaryExpr); isBin && b.Op == token.ADD {
			collect(b.X)
			collect(b.Y)
			return
		}
		if s, ok := evalStringExpr(e, consts); ok {
			hasString = true
			parts = append(parts, s)
			return
		}
		parts = append(parts, "expr_col")
	}
	collect(bin)
	if !hasString {
		return "", false
	}
	return strings.Join(parts, ""), true
}
func isSelectorCall(call *ast.CallExpr, aliases map[string]bool, name string) bool {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok || sel.Sel.Name != name {
		return false
	}
	id, ok := sel.X.(*ast.Ident)
	return ok && aliases[id.Name]
}

// packageCallIdent returns the package identifier name for calls including generic instantiations like cache.New[K, V](...).
func packageCallIdent(call *ast.CallExpr) (string, bool) {
	fun := call.Fun
	for {
		switch f := fun.(type) {
		case *ast.IndexExpr:
			fun = f.X
		case *ast.IndexListExpr:
			fun = f.X
		case *ast.ParenExpr:
			fun = f.X
		default:
			sel, ok := fun.(*ast.SelectorExpr)
			if !ok {
				return "", false
			}
			id, ok := sel.X.(*ast.Ident)
			if !ok {
				return "", false
			}
			return id.Name, true
		}
	}
}

func collectFieldNames(fl *ast.FieldList) []string {
	if fl == nil {
		return nil
	}
	var out []string
	for _, field := range fl.List {
		for _, name := range field.Names {
			if name.Name != "" && name.Name != "_" {
				out = append(out, name.Name)
			}
		}
	}
	return out
}

func cloneBoolMap(src map[string]bool) map[string]bool {
	dst := make(map[string]bool, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}

// hasUnshadowedPackageCall verifies a genuine runtime call against an imported package alias (not shadowed by params/locals).
func hasUnshadowedPackageCall(f *ast.File, aliases map[string]bool) bool {
	if len(aliases) == 0 {
		return false
	}
	found := false
	var walk func(node ast.Node, shadowed map[string]bool)
	walk = func(node ast.Node, shadowed map[string]bool) {
		if node == nil || found {
			return
		}
		switch n := node.(type) {
		case *ast.ImportSpec:
			return
		case *ast.File:
			for _, d := range n.Decls {
				walk(d, shadowed)
			}
		case *ast.FuncDecl:
			child := cloneBoolMap(shadowed)
			for _, name := range collectFieldNames(n.Recv) {
				child[name] = true
			}
			if n.Type != nil {
				for _, name := range collectFieldNames(n.Type.Params) {
					child[name] = true
				}
				for _, name := range collectFieldNames(n.Type.Results) {
					child[name] = true
				}
			}
			walk(n.Body, child)
		case *ast.FuncLit:
			child := cloneBoolMap(shadowed)
			if n.Type != nil {
				for _, name := range collectFieldNames(n.Type.Params) {
					child[name] = true
				}
				for _, name := range collectFieldNames(n.Type.Results) {
					child[name] = true
				}
			}
			walk(n.Body, child)
		case *ast.BlockStmt:
			child := cloneBoolMap(shadowed)
			for _, st := range n.List {
				walk(st, child)
			}
		case *ast.DeclStmt:
			walk(n.Decl, shadowed)
		case *ast.GenDecl:
			if n.Tok == token.TYPE {
				return
			}
			for _, spec := range n.Specs {
				vs, ok := spec.(*ast.ValueSpec)
				if !ok {
					continue
				}
				for _, v := range vs.Values {
					walk(v, shadowed)
				}
				for _, name := range vs.Names {
					if name.Name != "_" {
						shadowed[name.Name] = true
					}
				}
			}
		case *ast.AssignStmt:
			for _, rhs := range n.Rhs {
				walk(rhs, shadowed)
			}
			if n.Tok == token.DEFINE {
				for _, lhs := range n.Lhs {
					if id, ok := lhs.(*ast.Ident); ok && id.Name != "_" {
						shadowed[id.Name] = true
					}
				}
			}
		case *ast.IfStmt:
			child := cloneBoolMap(shadowed)
			walk(n.Init, child)
			walk(n.Cond, child)
			walk(n.Body, child)
			walk(n.Else, child)
		case *ast.ForStmt:
			child := cloneBoolMap(shadowed)
			walk(n.Init, child)
			walk(n.Cond, child)
			walk(n.Post, child)
			walk(n.Body, child)
		case *ast.RangeStmt:
			child := cloneBoolMap(shadowed)
			walk(n.X, child)
			if n.Tok == token.DEFINE {
				if id, ok := n.Key.(*ast.Ident); ok && id.Name != "_" {
					child[id.Name] = true
				}
				if id, ok := n.Value.(*ast.Ident); ok && id.Name != "_" {
					child[id.Name] = true
				}
			}
			walk(n.Body, child)
		case *ast.SwitchStmt:
			child := cloneBoolMap(shadowed)
			walk(n.Init, child)
			walk(n.Tag, child)
			walk(n.Body, child)
		case *ast.TypeSwitchStmt:
			child := cloneBoolMap(shadowed)
			walk(n.Init, child)
			walk(n.Assign, child)
			walk(n.Body, child)
		case *ast.CallExpr:
			if pkg, ok := packageCallIdent(n); ok && aliases[pkg] && !shadowed[pkg] {
				found = true
				return
			}
			walk(n.Fun, shadowed)
			for _, arg := range n.Args {
				walk(arg, shadowed)
			}
		default:
			ast.Inspect(node, func(child ast.Node) bool {
				if found || child == nil || child == node {
					return !found
				}
				switch child.(type) {
				case *ast.BlockStmt, *ast.FuncLit, *ast.GenDecl, *ast.AssignStmt, *ast.IfStmt, *ast.ForStmt, *ast.RangeStmt, *ast.SwitchStmt, *ast.TypeSwitchStmt, *ast.CallExpr:
					walk(child, shadowed)
					return false
				}
				return true
			})
		}
	}
	walk(f, map[string]bool{})
	return found
}

// Lexical scope stack for tracking distinct variable bindings across nested blocks.
type bindingScope struct {
	frames []map[string]string
}

func newBindingScope() *bindingScope {
	return &bindingScope{frames: []map[string]string{{}}}
}

func (s *bindingScope) push() {
	s.frames = append(s.frames, map[string]string{})
}

func (s *bindingScope) pop() {
	if len(s.frames) > 1 {
		s.frames = s.frames[:len(s.frames)-1]
	}
}

func (s *bindingScope) declare(name string, pos token.Pos) string {
	if name == "" || name == "_" {
		return ""
	}
	id := fmt.Sprintf("%s@%d", name, int(pos))
	s.frames[len(s.frames)-1][name] = id
	return id
}

func (s *bindingScope) lookup(name string) string {
	for i := len(s.frames) - 1; i >= 0; i-- {
		if id, ok := s.frames[i][name]; ok {
			return id
		}
	}
	return "outer:" + name
}

func (s *bindingScope) exprKey(expr ast.Expr) string {
	switch e := expr.(type) {
	case *ast.Ident:
		return s.lookup(e.Name)
	case *ast.SelectorExpr:
		if base := s.exprKey(e.X); base != "" {
			return base + "." + e.Sel.Name
		}
	case *ast.UnaryExpr:
		return s.exprKey(e.X)
	case *ast.StarExpr:
		return s.exprKey(e.X)
	case *ast.ParenExpr:
		return s.exprKey(e.X)
	}
	return ""
}

func (s *bindingScope) rootIdentID(expr ast.Expr) string {
	switch e := expr.(type) {
	case *ast.Ident:
		if e.Name == "_" {
			return ""
		}
		return s.lookup(e.Name)
	case *ast.SelectorExpr:
		return s.rootIdentID(e.X)
	case *ast.IndexExpr:
		return s.rootIdentID(e.X)
	case *ast.StarExpr:
		return s.rootIdentID(e.X)
	case *ast.ParenExpr:
		return s.rootIdentID(e.X)
	}
	return ""
}

func (s *bindingScope) collectIds(node ast.Node) map[string]bool {
	out := map[string]bool{}
	if node == nil {
		return out
	}
	ast.Inspect(node, func(n ast.Node) bool {
		if id, ok := n.(*ast.Ident); ok {
			out[s.lookup(id.Name)] = true
		}
		return true
	})
	return out
}

func (s *bindingScope) collectExprKeys(node ast.Node) map[string]bool {
	out := map[string]bool{}
	if node == nil {
		return out
	}
	ast.Inspect(node, func(n ast.Node) bool {
		if e, ok := n.(ast.Expr); ok {
			if k := s.exprKey(e); k != "" {
				out[k] = true
			}
		}
		return true
	})
	return out
}

func hasCallExpr(body *ast.BlockStmt) bool {
	if body == nil {
		return false
	}
	found := false
	ast.Inspect(body, func(n ast.Node) bool {
		if found {
			return false
		}
		if _, ok := n.(*ast.CallExpr); ok {
			found = true
			return false
		}
		return true
	})
	return found
}

func isTransportCall(call *ast.CallExpr, transportAliases map[string]bool, name string) bool {
	if sel, ok := call.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == name {
		if id, ok := sel.X.(*ast.Ident); ok && (len(transportAliases) == 0 || transportAliases[id.Name]) {
			return true
		}
	} else if id, ok := call.Fun.(*ast.Ident); ok && id.Name == name {
		return true
	}
	return false
}

func exprHasDirectEncodeCall(expr ast.Expr, jsonAliases, transportAliases map[string]bool) bool {
	if expr == nil {
		return false
	}
	found := false
	ast.Inspect(expr, func(n ast.Node) bool {
		if found {
			return false
		}
		if _, ok := n.(*ast.FuncLit); ok {
			return false
		}
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		if isSelectorCall(call, jsonAliases, "Marshal") || isTransportCall(call, transportAliases, "EncodeJSONPayload") {
			found = true
			return false
		}
		return true
	})
	return found
}

func unwrapParen(expr ast.Expr) ast.Expr {
	for {
		if p, ok := expr.(*ast.ParenExpr); ok {
			expr = p.X
			continue
		}
		return expr
	}
}

func isTestHelperPath(rel string) bool {
	parts := strings.Split(rel, "/")
	for _, p := range parts {
		if p == "testutil" || p == "testsupport" || p == "testkit" {
			return true
		}
	}
	return false
}

var pureCacheEncodeBuiltins = map[string]bool{
	"append": true, "len": true, "cap": true, "make": true, "copy": true,
	"min": true, "max": true, "clear": true, "new": true,
	"string": true, "byte": true, "rune": true,
	"int": true, "int32": true, "int64": true, "uint": true, "uint32": true, "uint64": true,
}

func isPureEncodingCall(call *ast.CallExpr, jsonAliases, transportAliases, pureStdAliases map[string]bool) (isPure bool, isEncode bool) {
	if isSelectorCall(call, jsonAliases, "Marshal") || isSelectorCall(call, jsonAliases, "MarshalIndent") {
		return true, true
	}
	if isTransportCall(call, transportAliases, "EncodeJSONPayload") {
		return true, true
	}
	switch fn := call.Fun.(type) {
	case *ast.Ident:
		if pureCacheEncodeBuiltins[fn.Name] {
			return true, false
		}
	case *ast.ArrayType:
		// Type conversion such as []byte(x)
		return true, false
	case *ast.SelectorExpr:
		if id, ok := fn.X.(*ast.Ident); ok && pureStdAliases[id.Name] {
			return true, false
		}
	}
	return false, false
}

func isReadThroughCacheGetCall(call *ast.CallExpr) (*ast.FuncLit, bool) {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok || sel.Sel.Name != "Get" || len(call.Args) != 3 {
		return nil, false
	}
	fn, ok := unwrapParen(call.Args[2]).(*ast.FuncLit)
	if !ok || fn.Type == nil || fn.Body == nil {
		return nil, false
	}
	if fn.Type.Params == nil || len(fn.Type.Params.List) != 1 {
		return nil, false
	}
	if fn.Type.Results == nil || len(fn.Type.Results.List) != 2 {
		return nil, false
	}
	return fn, true
}

func isShellCacheGetClosure(fn *ast.FuncLit, outerLocals map[string]bool, jsonAliases, transportAliases, pureStdAliases map[string]bool) bool {
	if len(outerLocals) == 0 || fn == nil || fn.Body == nil {
		return false
	}
	closureLocals := map[string]bool{}
	for _, name := range collectFieldNames(fn.Type.Params) {
		closureLocals[name] = true
	}
	for _, name := range collectFieldNames(fn.Type.Results) {
		closureLocals[name] = true
	}
	hasEncode := false
	hasNonPureCall := false
	usesOuterLocal := false

	ast.Inspect(fn.Body, func(n ast.Node) bool {
		if hasNonPureCall {
			return false
		}
		switch node := n.(type) {
		case *ast.AssignStmt:
			if node.Tok == token.DEFINE {
				for _, lhs := range node.Lhs {
					if id, ok := lhs.(*ast.Ident); ok && id.Name != "_" {
						closureLocals[id.Name] = true
					}
				}
			}
		case *ast.ValueSpec:
			for _, name := range node.Names {
				if name.Name != "_" {
					closureLocals[name.Name] = true
				}
			}
		case *ast.CallExpr:
			pure, enc := isPureEncodingCall(node, jsonAliases, transportAliases, pureStdAliases)
			if !pure {
				hasNonPureCall = true
				return false
			}
			if enc {
				hasEncode = true
			}
		case *ast.SelectorExpr:
			// Inspect X only; Sel is a field/method name, not an outer variable reference.
			if id, ok := node.X.(*ast.Ident); ok {
				if outerLocals[id.Name] && !closureLocals[id.Name] {
					usesOuterLocal = true
				}
			}
		case *ast.Ident:
			if outerLocals[node.Name] && !closureLocals[node.Name] {
				usesOuterLocal = true
			}
		}
		return true
	})
	return hasEncode && !hasNonPureCall && usesOuterLocal
}

// checkDoubleMarshal performs flow-sensitive, lexically scoped taint analysis within a function body.
//   - Tracks json.Marshal results across short declarations (`:=`), `var` declarations, reassignments,
//     and struct field assignments (`opts.ETagRevision = rev`).
//   - Tracks per-request json.Marshal and transport.EncodeJSONPayload values flowing into RespondConditionalBytes.
//   - Rejects shell loadBody/ComputeBody closures that return pre-loaded values without executing any call.
//   - Rejects shell ReadThroughCache.Get closures that only serialize pre-loaded outer locals.
//   - Rejects unhandled error returns from transport.RespondConditionalRevision.
//   - Clears taint when a variable is overwritten with an untainted value (`rev = "7"`).
func checkDoubleMarshal(recv, params *ast.FieldList, body *ast.BlockStmt, jsonAliases, transportAliases, pureStdAliases map[string]bool, rel string, fset *token.FileSet) []string {
	if body == nil {
		return nil
	}
	scope := newBindingScope()
	for _, fl := range []*ast.FieldList{recv, params} {
		if fl == nil {
			continue
		}
		for _, field := range fl.List {
			for _, name := range field.Names {
				scope.declare(name.Name, name.Pos())
			}
		}
	}

	marshaledArgKeys := map[string]bool{}
	taintedVars := map[string]bool{}
	encodeTaintedVars := map[string]bool{}
	shellFuncVars := map[string]bool{}
	shellOptsVars := map[string]bool{}
	localVars := map[string]bool{}
	var errs []string

	exprIsTainted := func(e ast.Expr) bool {
		if e == nil {
			return false
		}
		for id := range scope.collectIds(e) {
			if taintedVars[id] {
				return true
			}
		}
		return false
	}

	exprIsEncodeTainted := func(e ast.Expr) bool {
		if e == nil {
			return false
		}
		for id := range scope.collectIds(e) {
			if encodeTaintedVars[id] {
				return true
			}
		}
		return false
	}

	isShellClosure := func(e ast.Expr) bool {
		e = unwrapParen(e)
		switch v := e.(type) {
		case *ast.FuncLit:
			return !hasCallExpr(v.Body)
		case *ast.Ident:
			return shellFuncVars[scope.lookup(v.Name)]
		}
		return false
	}

	compositeHasShellComputeBody := func(e ast.Expr) bool {
		e = unwrapParen(e)
		if u, ok := e.(*ast.UnaryExpr); ok && u.Op == token.AND {
			e = unwrapParen(u.X)
		}
		cl, ok := e.(*ast.CompositeLit)
		if !ok {
			return false
		}
		for _, elt := range cl.Elts {
			kv, ok := elt.(*ast.KeyValueExpr)
			if !ok {
				continue
			}
			if keyID, ok := kv.Key.(*ast.Ident); ok && keyID.Name == "ComputeBody" {
				if isShellClosure(kv.Value) {
					return true
				}
			}
		}
		return false
	}

	var walkStmt func(stmt ast.Stmt)
	var walkExpr func(expr ast.Expr)

	walkExpr = func(expr ast.Expr) {
		if expr == nil {
			return
		}
		ast.Inspect(expr, func(n ast.Node) bool {
			if _, ok := n.(*ast.FuncLit); ok {
				return false
			}
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			if isSelectorCall(call, jsonAliases, "Marshal") && len(call.Args) >= 1 {
				if k := scope.exprKey(call.Args[0]); k != "" {
					marshaledArgKeys[k] = true
				}
			}
			if isTransportCall(call, transportAliases, "RespondConditionalJSON") {
				usedKeys := scope.collectExprKeys(call)
				usedIDs := scope.collectIds(call)
				overlap := false
				for k := range marshaledArgKeys {
					if usedKeys[k] {
						overlap = true
						break
					}
				}
				if !overlap {
					for v := range taintedVars {
						if usedIDs[v] {
							overlap = true
							break
						}
					}
				}
				if overlap {
					pos := fset.Position(call.Pos())
					errs = append(errs, fmt.Sprintf("GATE-GO-ETAG %s:%d: forbidden json.Marshal before RespondConditionalJSON (double serialization); use RespondConditionalRevision or RespondConditionalBytes", rel, pos.Line))
				}
				shellCompute := false
				for _, arg := range call.Args {
					if compositeHasShellComputeBody(arg) {
						shellCompute = true
						break
					}
					if rootID := scope.rootIdentID(arg); rootID != "" && shellOptsVars[rootID] {
						shellCompute = true
						break
					}
				}
				if shellCompute {
					pos := fset.Position(call.Pos())
					errs = append(errs, fmt.Sprintf("GATE-GO-ETAG %s:%d: loadBody/ComputeBody closure returns pre-loaded data without deferred query execution, defeating 304 database short-circuit", rel, pos.Line))
				}
			}
			if isTransportCall(call, transportAliases, "RespondConditionalRevision") {
				if len(call.Args) >= 6 && isShellClosure(call.Args[5]) {
					pos := fset.Position(call.Pos())
					errs = append(errs, fmt.Sprintf("GATE-GO-ETAG %s:%d: loadBody/ComputeBody closure returns pre-loaded data without deferred query execution, defeating 304 database short-circuit", rel, pos.Line))
				}
			}
			if isTransportCall(call, transportAliases, "RespondConditionalBytes") {
				badBytes := false
				for _, arg := range call.Args {
					if exprIsEncodeTainted(arg) || exprHasDirectEncodeCall(arg, jsonAliases, transportAliases) {
						badBytes = true
						break
					}
				}
				if badBytes {
					pos := fset.Position(call.Pos())
					errs = append(errs, fmt.Sprintf("GATE-GO-ETAG %s:%d: RespondConditionalBytes requires an L3 ReadThroughCache-backed EncodedPayload; per-request json.Marshal before 304 check is forbidden", rel, pos.Line))
				}
			}
			if fnLit, isCacheGet := isReadThroughCacheGetCall(call); isCacheGet {
				if isShellCacheGetClosure(fnLit, localVars, jsonAliases, transportAliases, pureStdAliases) {
					pos := fset.Position(call.Pos())
					errs = append(errs, fmt.Sprintf("GATE-GO-ETAG %s:%d: ReadThroughCache.Get loader closure only serializes pre-loaded outer data without executing the underlying read inside singleflight/LRU", rel, pos.Line))
				}
			}
			return true
		})
	}

	walkBlock := func(blk *ast.BlockStmt) {
		if blk == nil {
			return
		}
		scope.push()
		defer scope.pop()
		for _, st := range blk.List {
			walkStmt(st)
		}
	}

	applyWrite := func(lhs ast.Expr, isDefine bool, rhsTainted bool, rhsEncodeTainted bool, rhsShellFunc bool, rhsShellOpts bool) {
		if id, ok := lhs.(*ast.Ident); ok {
			if id.Name == "_" {
				return
			}
			var targetID string
			if isDefine {
				localVars[id.Name] = true
				if existing, exists := scope.frames[len(scope.frames)-1][id.Name]; exists {
					targetID = existing
				} else {
					targetID = scope.declare(id.Name, id.Pos())
				}
			} else {
				targetID = scope.lookup(id.Name)
			}
			if rhsTainted {
				taintedVars[targetID] = true
			} else {
				delete(taintedVars, targetID)
			}
			if rhsEncodeTainted {
				encodeTaintedVars[targetID] = true
			} else {
				delete(encodeTaintedVars, targetID)
			}
			if rhsShellFunc {
				shellFuncVars[targetID] = true
			} else {
				delete(shellFuncVars, targetID)
			}
			if rhsShellOpts {
				shellOptsVars[targetID] = true
			} else {
				delete(shellOptsVars, targetID)
			}
			return
		}
		if sel, ok := lhs.(*ast.SelectorExpr); ok && sel.Sel.Name == "ComputeBody" {
			if rootID := scope.rootIdentID(sel.X); rootID != "" {
				if rhsShellFunc {
					shellOptsVars[rootID] = true
				} else {
					delete(shellOptsVars, rootID)
				}
			}
		}
		// Field or index assignment (e.g. opts.ETagRevision = rev): propagate taint to the base container.
		if rhsTainted {
			if rootID := scope.rootIdentID(lhs); rootID != "" {
				taintedVars[rootID] = true
			}
		}
		if rhsEncodeTainted {
			if rootID := scope.rootIdentID(lhs); rootID != "" {
				encodeTaintedVars[rootID] = true
			}
		}
	}

	stmtTerminates := func(st ast.Stmt) bool {
		if st == nil {
			return false
		}
		if blk, ok := st.(*ast.BlockStmt); ok {
			if len(blk.List) == 0 {
				return false
			}
			st = blk.List[len(blk.List)-1]
		}
		_, isRet := st.(*ast.ReturnStmt)
		return isRet
	}

	caseTerminates := func(list []ast.Stmt) bool {
		if len(list) == 0 {
			return false
		}
		_, isRet := list[len(list)-1].(*ast.ReturnStmt)
		return isRet
	}
	mergeTaint := func(dst, src map[string]bool) map[string]bool {
		out := cloneBoolMap(dst)
		for k, v := range src {
			if v {
				out[k] = true
			}
		}
		return out
	}

	evalRhsFlags := func(rhs ast.Expr) (marshalTaint, encodeTaint, shellFn, shellOpts bool) {
		isMarshal := false
		isEncode := false
		if call, ok := rhs.(*ast.CallExpr); ok {
			if isSelectorCall(call, jsonAliases, "Marshal") {
				isMarshal = true
				isEncode = true
			} else if isTransportCall(call, transportAliases, "EncodeJSONPayload") {
				isEncode = true
			}
		}
		if !isEncode && exprHasDirectEncodeCall(rhs, jsonAliases, transportAliases) {
			isEncode = true
		}
		marshalTaint = isMarshal || exprIsTainted(rhs)
		encodeTaint = isEncode || exprIsEncodeTainted(rhs)
		shellFn = isShellClosure(rhs)
		shellOpts = compositeHasShellComputeBody(rhs)
		if !shellOpts {
			if rootID := scope.rootIdentID(rhs); rootID != "" && shellOptsVars[rootID] {
				shellOpts = true
			}
		}
		return
	}

	walkStmt = func(stmt ast.Stmt) {
		if stmt == nil {
			return
		}
		switch s := stmt.(type) {
		case *ast.BlockStmt:
			walkBlock(s)
		case *ast.DeclStmt:
			gd, ok := s.Decl.(*ast.GenDecl)
			if !ok || gd.Tok != token.VAR {
				return
			}
			for _, spec := range gd.Specs {
				vs, ok := spec.(*ast.ValueSpec)
				if !ok {
					continue
				}
				for _, v := range vs.Values {
					walkExpr(v)
				}
				if len(vs.Values) == 1 && len(vs.Names) >= 1 {
					mt, et, sf, so := evalRhsFlags(vs.Values[0])
					for idx, name := range vs.Names {
						id := scope.declare(name.Name, name.Pos())
						if id == "" {
							continue
						}
						localVars[name.Name] = true
						if idx == 0 {
							if mt {
								taintedVars[id] = true
							}
							if et {
								encodeTaintedVars[id] = true
							}
							if sf {
								shellFuncVars[id] = true
							}
							if so {
								shellOptsVars[id] = true
							}
						}
					}
				} else {
					type flags struct{ mt, et, sf, so bool }
					rhsFlags := make([]flags, len(vs.Values))
					for idx, v := range vs.Values {
						mt, et, sf, so := evalRhsFlags(v)
						rhsFlags[idx] = flags{mt, et, sf, so}
					}
					for idx, name := range vs.Names {
						id := scope.declare(name.Name, name.Pos())
						if id == "" || idx >= len(rhsFlags) {
							continue
						}
						localVars[name.Name] = true
						if rhsFlags[idx].mt {
							taintedVars[id] = true
						}
						if rhsFlags[idx].et {
							encodeTaintedVars[id] = true
						}
						if rhsFlags[idx].sf {
							shellFuncVars[id] = true
						}
						if rhsFlags[idx].so {
							shellOptsVars[id] = true
						}
					}
				}
			}
		case *ast.AssignStmt:
			if len(s.Lhs) == 1 && len(s.Rhs) == 1 {
				if id, ok := s.Lhs[0].(*ast.Ident); ok && id.Name == "_" {
					if call, ok := unwrapParen(s.Rhs[0]).(*ast.CallExpr); ok && isTransportCall(call, transportAliases, "RespondConditionalRevision") {
						pos := fset.Position(call.Pos())
						errs = append(errs, fmt.Sprintf("GATE-GO-ETAG %s:%d: unhandled error from transport.RespondConditionalRevision; delegate loadBody errors to the module error mapper", rel, pos.Line))
					}
				}
			}
			// Evaluate ALL RHS expressions before applying ANY LHS writes (Go parallel assignment semantics).
			for _, rhs := range s.Rhs {
				walkExpr(rhs)
			}
			isDef := s.Tok == token.DEFINE
			if len(s.Rhs) == 1 && len(s.Lhs) >= 1 {
				rhs := s.Rhs[0]
				mt, et, sf, so := evalRhsFlags(rhs)
				tRest := exprIsTainted(rhs)
				eRest := exprIsEncodeTainted(rhs)
				for idx, lhs := range s.Lhs {
					if idx == 0 {
						applyWrite(lhs, isDef, mt, et, sf, so)
					} else {
						applyWrite(lhs, isDef, tRest, eRest, false, false)
					}
				}
			} else {
				type flags struct{ mt, et, sf, so bool }
				rhsFlags := make([]flags, len(s.Rhs))
				for idx, rhs := range s.Rhs {
					mt, et, sf, so := evalRhsFlags(rhs)
					rhsFlags[idx] = flags{mt, et, sf, so}
				}
				for idx, lhs := range s.Lhs {
					if idx >= len(rhsFlags) {
						continue
					}
					f := rhsFlags[idx]
					applyWrite(lhs, isDef, f.mt, f.et, f.sf, f.so)
				}
			}
		case *ast.ExprStmt:
			if call, ok := unwrapParen(s.X).(*ast.CallExpr); ok && isTransportCall(call, transportAliases, "RespondConditionalRevision") {
				pos := fset.Position(call.Pos())
				errs = append(errs, fmt.Sprintf("GATE-GO-ETAG %s:%d: unhandled error from transport.RespondConditionalRevision; delegate loadBody errors to the module error mapper", rel, pos.Line))
			}
			walkExpr(s.X)
		case *ast.ReturnStmt:
			for _, r := range s.Results {
				walkExpr(r)
			}
		case *ast.IfStmt:
			scope.push()
			defer scope.pop()
			walkStmt(s.Init)
			walkExpr(s.Cond)
			beforeTaint := cloneBoolMap(taintedVars)
			beforeEncode := cloneBoolMap(encodeTaintedVars)
			beforeShellFn := cloneBoolMap(shellFuncVars)
			beforeShellOpts := cloneBoolMap(shellOptsVars)
			beforeMarshaled := cloneBoolMap(marshaledArgKeys)
			walkBlock(s.Body)
			thenTaint := cloneBoolMap(taintedVars)
			thenEncode := cloneBoolMap(encodeTaintedVars)
			thenShellFn := cloneBoolMap(shellFuncVars)
			thenShellOpts := cloneBoolMap(shellOptsVars)
			thenMarshaled := cloneBoolMap(marshaledArgKeys)
			thenEnds := stmtTerminates(s.Body)
			if s.Else != nil {
				taintedVars = cloneBoolMap(beforeTaint)
				encodeTaintedVars = cloneBoolMap(beforeEncode)
				shellFuncVars = cloneBoolMap(beforeShellFn)
				shellOptsVars = cloneBoolMap(beforeShellOpts)
				marshaledArgKeys = cloneBoolMap(beforeMarshaled)
				walkStmt(s.Else)
				elseEnds := stmtTerminates(s.Else)
				switch {
				case thenEnds && !elseEnds:
					// Keep only else state.
				case !thenEnds && elseEnds:
					taintedVars = thenTaint
					encodeTaintedVars = thenEncode
					shellFuncVars = thenShellFn
					shellOptsVars = thenShellOpts
					marshaledArgKeys = thenMarshaled
				default:
					taintedVars = mergeTaint(thenTaint, taintedVars)
					encodeTaintedVars = mergeTaint(thenEncode, encodeTaintedVars)
					shellFuncVars = mergeTaint(thenShellFn, shellFuncVars)
					shellOptsVars = mergeTaint(thenShellOpts, shellOptsVars)
					marshaledArgKeys = mergeTaint(thenMarshaled, marshaledArgKeys)
				}
			} else if thenEnds {
				taintedVars = beforeTaint
				encodeTaintedVars = beforeEncode
				shellFuncVars = beforeShellFn
				shellOptsVars = beforeShellOpts
				marshaledArgKeys = beforeMarshaled
			} else {
				taintedVars = mergeTaint(beforeTaint, thenTaint)
				encodeTaintedVars = mergeTaint(beforeEncode, thenEncode)
				shellFuncVars = mergeTaint(beforeShellFn, thenShellFn)
				shellOptsVars = mergeTaint(beforeShellOpts, thenShellOpts)
				marshaledArgKeys = mergeTaint(beforeMarshaled, thenMarshaled)
			}
		case *ast.ForStmt:
			scope.push()
			defer scope.pop()
			walkStmt(s.Init)
			walkExpr(s.Cond)
			beforeTaint := cloneBoolMap(taintedVars)
			beforeEncode := cloneBoolMap(encodeTaintedVars)
			beforeShellFn := cloneBoolMap(shellFuncVars)
			beforeShellOpts := cloneBoolMap(shellOptsVars)
			beforeMarshaled := cloneBoolMap(marshaledArgKeys)
			walkBlock(s.Body)
			walkStmt(s.Post)
			taintedVars = mergeTaint(beforeTaint, taintedVars)
			encodeTaintedVars = mergeTaint(beforeEncode, encodeTaintedVars)
			shellFuncVars = mergeTaint(beforeShellFn, shellFuncVars)
			shellOptsVars = mergeTaint(beforeShellOpts, shellOptsVars)
			marshaledArgKeys = mergeTaint(beforeMarshaled, marshaledArgKeys)
		case *ast.RangeStmt:
			scope.push()
			defer scope.pop()
			walkExpr(s.X)
			if s.Tok == token.DEFINE {
				if id, ok := s.Key.(*ast.Ident); ok {
					scope.declare(id.Name, id.Pos())
				}
				if id, ok := s.Value.(*ast.Ident); ok {
					scope.declare(id.Name, id.Pos())
				}
			}
			beforeTaint := cloneBoolMap(taintedVars)
			beforeEncode := cloneBoolMap(encodeTaintedVars)
			beforeShellFn := cloneBoolMap(shellFuncVars)
			beforeShellOpts := cloneBoolMap(shellOptsVars)
			beforeMarshaled := cloneBoolMap(marshaledArgKeys)
			walkBlock(s.Body)
			taintedVars = mergeTaint(beforeTaint, taintedVars)
			encodeTaintedVars = mergeTaint(beforeEncode, encodeTaintedVars)
			shellFuncVars = mergeTaint(beforeShellFn, shellFuncVars)
			shellOptsVars = mergeTaint(beforeShellOpts, shellOptsVars)
			marshaledArgKeys = mergeTaint(beforeMarshaled, marshaledArgKeys)
		case *ast.SwitchStmt:
			scope.push()
			defer scope.pop()
			walkStmt(s.Init)
			walkExpr(s.Tag)
			beforeTaint := cloneBoolMap(taintedVars)
			beforeEncode := cloneBoolMap(encodeTaintedVars)
			beforeShellFn := cloneBoolMap(shellFuncVars)
			beforeShellOpts := cloneBoolMap(shellOptsVars)
			beforeMarshaled := cloneBoolMap(marshaledArgKeys)
			mergedTaint := map[string]bool{}
			mergedEncode := map[string]bool{}
			mergedShellFn := map[string]bool{}
			mergedShellOpts := map[string]bool{}
			mergedMarshaled := map[string]bool{}
			hasDefault := false
			if s.Body != nil {
				for _, clause := range s.Body.List {
					cc, ok := clause.(*ast.CaseClause)
					if !ok {
						continue
					}
					if len(cc.List) == 0 {
						hasDefault = true
					}
					taintedVars = cloneBoolMap(beforeTaint)
					encodeTaintedVars = cloneBoolMap(beforeEncode)
					shellFuncVars = cloneBoolMap(beforeShellFn)
					shellOptsVars = cloneBoolMap(beforeShellOpts)
					marshaledArgKeys = cloneBoolMap(beforeMarshaled)
					walkStmt(cc)
					if !caseTerminates(cc.Body) {
						mergedTaint = mergeTaint(mergedTaint, taintedVars)
						mergedEncode = mergeTaint(mergedEncode, encodeTaintedVars)
						mergedShellFn = mergeTaint(mergedShellFn, shellFuncVars)
						mergedShellOpts = mergeTaint(mergedShellOpts, shellOptsVars)
						mergedMarshaled = mergeTaint(mergedMarshaled, marshaledArgKeys)
					}
				}
			}
			if !hasDefault {
				mergedTaint = mergeTaint(mergedTaint, beforeTaint)
				mergedEncode = mergeTaint(mergedEncode, beforeEncode)
				mergedShellFn = mergeTaint(mergedShellFn, beforeShellFn)
				mergedShellOpts = mergeTaint(mergedShellOpts, beforeShellOpts)
				mergedMarshaled = mergeTaint(mergedMarshaled, beforeMarshaled)
			}
			taintedVars = mergedTaint
			encodeTaintedVars = mergedEncode
			shellFuncVars = mergedShellFn
			shellOptsVars = mergedShellOpts
			marshaledArgKeys = mergedMarshaled
		case *ast.TypeSwitchStmt:
			scope.push()
			defer scope.pop()
			walkStmt(s.Init)
			walkStmt(s.Assign)
			beforeTaint := cloneBoolMap(taintedVars)
			beforeEncode := cloneBoolMap(encodeTaintedVars)
			beforeShellFn := cloneBoolMap(shellFuncVars)
			beforeShellOpts := cloneBoolMap(shellOptsVars)
			beforeMarshaled := cloneBoolMap(marshaledArgKeys)
			mergedTaint := map[string]bool{}
			mergedEncode := map[string]bool{}
			mergedShellFn := map[string]bool{}
			mergedShellOpts := map[string]bool{}
			mergedMarshaled := map[string]bool{}
			hasDefault := false
			if s.Body != nil {
				for _, clause := range s.Body.List {
					cc, ok := clause.(*ast.CaseClause)
					if !ok {
						continue
					}
					if len(cc.List) == 0 {
						hasDefault = true
					}
					taintedVars = cloneBoolMap(beforeTaint)
					encodeTaintedVars = cloneBoolMap(beforeEncode)
					shellFuncVars = cloneBoolMap(beforeShellFn)
					shellOptsVars = cloneBoolMap(beforeShellOpts)
					marshaledArgKeys = cloneBoolMap(beforeMarshaled)
					walkStmt(cc)
					if !caseTerminates(cc.Body) {
						mergedTaint = mergeTaint(mergedTaint, taintedVars)
						mergedEncode = mergeTaint(mergedEncode, encodeTaintedVars)
						mergedShellFn = mergeTaint(mergedShellFn, shellFuncVars)
						mergedShellOpts = mergeTaint(mergedShellOpts, shellOptsVars)
						mergedMarshaled = mergeTaint(mergedMarshaled, marshaledArgKeys)
					}
				}
			}
			if !hasDefault {
				mergedTaint = mergeTaint(mergedTaint, beforeTaint)
				mergedEncode = mergeTaint(mergedEncode, beforeEncode)
				mergedShellFn = mergeTaint(mergedShellFn, beforeShellFn)
				mergedShellOpts = mergeTaint(mergedShellOpts, beforeShellOpts)
				mergedMarshaled = mergeTaint(mergedMarshaled, beforeMarshaled)
			}
			taintedVars = mergedTaint
			encodeTaintedVars = mergedEncode
			shellFuncVars = mergedShellFn
			shellOptsVars = mergedShellOpts
			marshaledArgKeys = mergedMarshaled
		case *ast.CaseClause:
			for _, e := range s.List {
				walkExpr(e)
			}
			scope.push()
			defer scope.pop()
			for _, st := range s.Body {
				walkStmt(st)
			}
		case *ast.SelectStmt:
			beforeTaint := cloneBoolMap(taintedVars)
			beforeEncode := cloneBoolMap(encodeTaintedVars)
			beforeShellFn := cloneBoolMap(shellFuncVars)
			beforeShellOpts := cloneBoolMap(shellOptsVars)
			beforeMarshaled := cloneBoolMap(marshaledArgKeys)
			mergedTaint := map[string]bool{}
			mergedEncode := map[string]bool{}
			mergedShellFn := map[string]bool{}
			mergedShellOpts := map[string]bool{}
			mergedMarshaled := map[string]bool{}
			branchCount := 0
			if s.Body != nil {
				for _, clause := range s.Body.List {
					cc, ok := clause.(*ast.CommClause)
					if !ok {
						continue
					}
					branchCount++
					taintedVars = cloneBoolMap(beforeTaint)
					encodeTaintedVars = cloneBoolMap(beforeEncode)
					shellFuncVars = cloneBoolMap(beforeShellFn)
					shellOptsVars = cloneBoolMap(beforeShellOpts)
					marshaledArgKeys = cloneBoolMap(beforeMarshaled)
					walkStmt(cc)
					if !caseTerminates(cc.Body) {
						mergedTaint = mergeTaint(mergedTaint, taintedVars)
						mergedEncode = mergeTaint(mergedEncode, encodeTaintedVars)
						mergedShellFn = mergeTaint(mergedShellFn, shellFuncVars)
						mergedShellOpts = mergeTaint(mergedShellOpts, shellOptsVars)
						mergedMarshaled = mergeTaint(mergedMarshaled, marshaledArgKeys)
					}
				}
			}
			if branchCount > 0 {
				taintedVars = mergedTaint
				encodeTaintedVars = mergedEncode
				shellFuncVars = mergedShellFn
				shellOptsVars = mergedShellOpts
				marshaledArgKeys = mergedMarshaled
			} else {
				taintedVars = beforeTaint
				encodeTaintedVars = beforeEncode
				shellFuncVars = beforeShellFn
				shellOptsVars = beforeShellOpts
				marshaledArgKeys = beforeMarshaled
			}
		case *ast.CommClause:
			scope.push()
			defer scope.pop()
			walkStmt(s.Comm)
			for _, st := range s.Body {
				walkStmt(st)
			}
		case *ast.DeferStmt:
			walkExpr(s.Call)
		case *ast.GoStmt:
			walkExpr(s.Call)
		case *ast.LabeledStmt:
			walkStmt(s.Stmt)
		}
	}

	walkBlock(body)
	return errs
}

func cloneMap(src map[string]string) map[string]string {
	dst := make(map[string]string, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}

// walkSqlc performs lexically scoped constant tracking (including parameter shadowing) while checking SQL.
func walkSqlc(node ast.Node, scope map[string]string, fmtAliases map[string]bool, rel string, fset *token.FileSet, errs *[]string) {
	if node == nil {
		return
	}
	switch n := node.(type) {
	case *ast.ImportSpec:
		return
	case *ast.File:
		for _, decl := range n.Decls {
			walkSqlc(decl, scope, fmtAliases, rel, fset, errs)
		}
	case *ast.FuncDecl:
		if n.Body != nil {
			child := cloneMap(scope)
			for _, name := range collectFieldNames(n.Recv) {
				delete(child, name)
			}
			if n.Type != nil {
				for _, name := range collectFieldNames(n.Type.Params) {
					delete(child, name)
				}
				for _, name := range collectFieldNames(n.Type.Results) {
					delete(child, name)
				}
			}
			walkSqlc(n.Body, child, fmtAliases, rel, fset, errs)
		}
	case *ast.FuncLit:
		if n.Body != nil {
			child := cloneMap(scope)
			if n.Type != nil {
				for _, name := range collectFieldNames(n.Type.Params) {
					delete(child, name)
				}
				for _, name := range collectFieldNames(n.Type.Results) {
					delete(child, name)
				}
			}
			walkSqlc(n.Body, child, fmtAliases, rel, fset, errs)
		}
	case *ast.IfStmt:
		child := cloneMap(scope)
		walkSqlc(n.Init, child, fmtAliases, rel, fset, errs)
		walkSqlc(n.Cond, child, fmtAliases, rel, fset, errs)
		walkSqlc(n.Body, child, fmtAliases, rel, fset, errs)
		walkSqlc(n.Else, child, fmtAliases, rel, fset, errs)
	case *ast.ForStmt:
		child := cloneMap(scope)
		walkSqlc(n.Init, child, fmtAliases, rel, fset, errs)
		walkSqlc(n.Cond, child, fmtAliases, rel, fset, errs)
		walkSqlc(n.Post, child, fmtAliases, rel, fset, errs)
		walkSqlc(n.Body, child, fmtAliases, rel, fset, errs)
	case *ast.RangeStmt:
		child := cloneMap(scope)
		walkSqlc(n.X, child, fmtAliases, rel, fset, errs)
		if n.Tok == token.DEFINE {
			if id, ok := n.Key.(*ast.Ident); ok {
				delete(child, id.Name)
			}
			if id, ok := n.Value.(*ast.Ident); ok {
				delete(child, id.Name)
			}
		}
		walkSqlc(n.Body, child, fmtAliases, rel, fset, errs)
	case *ast.SwitchStmt:
		child := cloneMap(scope)
		walkSqlc(n.Init, child, fmtAliases, rel, fset, errs)
		walkSqlc(n.Tag, child, fmtAliases, rel, fset, errs)
		walkSqlc(n.Body, child, fmtAliases, rel, fset, errs)
	case *ast.TypeSwitchStmt:
		child := cloneMap(scope)
		walkSqlc(n.Init, child, fmtAliases, rel, fset, errs)
		walkSqlc(n.Assign, child, fmtAliases, rel, fset, errs)
		walkSqlc(n.Body, child, fmtAliases, rel, fset, errs)
	case *ast.BlockStmt:
		child := cloneMap(scope)
		for _, st := range n.List {
			walkSqlc(st, child, fmtAliases, rel, fset, errs)
		}
	case *ast.GenDecl:
		for _, spec := range n.Specs {
			walkSqlc(spec, scope, fmtAliases, rel, fset, errs)
		}
	case *ast.ValueSpec:
		for i, name := range n.Names {
			if i < len(n.Values) {
				walkSqlc(n.Values[i], scope, fmtAliases, rel, fset, errs)
				if s, ok := evalStringExpr(n.Values[i], scope); ok {
					scope[name.Name] = s
				} else {
					delete(scope, name.Name)
				}
			} else {
				delete(scope, name.Name)
			}
		}
	case *ast.DeclStmt:
		walkSqlc(n.Decl, scope, fmtAliases, rel, fset, errs)
	case *ast.AssignStmt:
		for _, rhs := range n.Rhs {
			walkSqlc(rhs, scope, fmtAliases, rel, fset, errs)
		}
		for i, lhs := range n.Lhs {
			if id, ok := lhs.(*ast.Ident); ok {
				if i < len(n.Rhs) {
					if s, ok := evalStringExpr(n.Rhs[i], scope); ok {
						scope[id.Name] = s
					} else {
						delete(scope, id.Name)
					}
				} else {
					delete(scope, id.Name)
				}
			}
		}
	case *ast.CallExpr:
		if isSelectorCall(n, fmtAliases, "Sprintf") && len(n.Args) >= 1 {
			if s, ok := evalStringExpr(n.Args[0], scope); ok && sprintfSQLRe.MatchString(s) {
				pos := fset.Position(n.Pos())
				*errs = append(*errs, fmt.Sprintf("GATE-GO-SQLC %s:%d: forbidden fmt.Sprintf SQL construction; use sqlc or Masterminds/squirrel", rel, pos.Line))
			}
		}
		walkSqlc(n.Fun, scope, fmtAliases, rel, fset, errs)
		for _, arg := range n.Args {
			walkSqlc(arg, scope, fmtAliases, rel, fset, errs)
		}
	case *ast.BinaryExpr:
		if n.Op == token.ADD {
			if s, ok := flattenStringConcat(n, scope); ok && matchesRawSQL(s) {
				pos := fset.Position(n.Pos())
				*errs = append(*errs, fmt.Sprintf("GATE-GO-SQLC %s:%d: forbidden inline SQL expression in Go source; move static queries to sqlc or build dynamic filters with squirrel", rel, pos.Line))
				return
			}
		}
		walkSqlc(n.X, scope, fmtAliases, rel, fset, errs)
		walkSqlc(n.Y, scope, fmtAliases, rel, fset, errs)
	case *ast.BasicLit:
		if n.Kind == token.STRING {
			if s, ok := evalStringExpr(n, scope); ok && matchesRawSQL(s) {
				pos := fset.Position(n.Pos())
				*errs = append(*errs, fmt.Sprintf("GATE-GO-SQLC %s:%d: forbidden inline SQL literal in Go source; move static queries to sqlc or build dynamic filters with squirrel", rel, pos.Line))
			}
		}
	default:
		ast.Inspect(node, func(child ast.Node) bool {
			if child == nil || child == node {
				return true
			}
			switch child.(type) {
			case *ast.BlockStmt, *ast.FuncLit, *ast.IfStmt, *ast.ForStmt, *ast.RangeStmt, *ast.SwitchStmt, *ast.TypeSwitchStmt, *ast.ValueSpec, *ast.AssignStmt, *ast.CallExpr, *ast.BinaryExpr, *ast.BasicLit:
				walkSqlc(child, scope, fmtAliases, rel, fset, errs)
				return false
			}
			return true
		})
	}
}

func main() {
	rootFlag := flag.String("root", ".", "repository root")
	gatesFlag := flag.String("gates", "", "comma-separated Go gates")
	flag.Parse()

	absRoot, err := filepath.Abs(*rootFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "invalid root path: %v\n", err)
		os.Exit(2)
	}
	root, err := filepath.EvalSymlinks(absRoot)
	if err != nil {
		fmt.Fprintf(os.Stderr, "root directory not accessible: %v\n", err)
		os.Exit(2)
	}
	info, statErr := os.Stat(root)
	if statErr != nil || !info.IsDir() {
		fmt.Fprintf(os.Stderr, "root directory not accessible: %s\n", root)
		os.Exit(2)
	}

	gateSet := map[string]bool{}
	for _, g := range strings.Split(*gatesFlag, ",") {
		g = strings.TrimSpace(g)
		if g != "" {
			gateSet[g] = true
		}
	}

	modPath := readModulePath(root)
	isPlatform := modPath == "github.com/StuHelper/stuhelper-platform"
	out := output{Errors: []string{}}
	fset := token.NewFileSet()

	pkgConsts := map[string]map[string]string{}
	type parsedFile struct {
		rel  string
		dir  string
		file *ast.File
	}
	var parsedFiles []parsedFile

	walkErr := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if p != root && ignoredGoDirs[d.Name()] {
				return filepath.SkipDir
			}
			return nil
		}
		relPath, err := filepath.Rel(root, p)
		if err != nil {
			return err
		}
		relPath = filepath.ToSlash(relPath)
		if !isProdGo(relPath) {
			return nil
		}
		f, parseErr := parser.ParseFile(fset, p, nil, 0)
		if parseErr != nil {
			out.Errors = append(out.Errors, fmt.Sprintf("GO-PARSE %s: %v", relPath, parseErr))
			return nil
		}
		dir := filepath.Dir(relPath)
		if pkgConsts[dir] == nil {
			pkgConsts[dir] = map[string]string{}
		}
		for _, decl := range f.Decls {
			gd, ok := decl.(*ast.GenDecl)
			if !ok || gd.Tok != token.CONST {
				continue
			}
			for _, spec := range gd.Specs {
				vs, ok := spec.(*ast.ValueSpec)
				if !ok {
					continue
				}
				for i, name := range vs.Names {
					if i < len(vs.Values) {
						if s, ok := evalStringExpr(vs.Values[i], pkgConsts[dir]); ok {
							pkgConsts[dir][name.Name] = s
						}
					}
				}
			}
		}
		parsedFiles = append(parsedFiles, parsedFile{rel: relPath, dir: dir, file: f})
		return nil
	})
	if walkErr != nil {
		fmt.Fprintf(os.Stderr, "walk failed: %v\n", walkErr)
		os.Exit(2)
	}

	callsPgxpoolNew := false
	usesOtelPgx := false

	for _, pf := range parsedFiles {
		f := pf.file
		rel := pf.rel
		consts := pkgConsts[pf.dir]

		fmtAliases := map[string]bool{}
		jsonAliases := map[string]bool{}
		transportAliases := map[string]bool{}
		cacheAliases := map[string]bool{}
		pureStdAliases := map[string]bool{}
		pgxpoolAliases := map[string]bool{}
		otelpgxAliases := map[string]bool{}
		telemetryAliases := map[string]bool{}

		for _, imp := range f.Imports {
			impPath, err := strconv.Unquote(imp.Path.Value)
			if err != nil {
				continue
			}
			local := importLocalName(imp, impPath)
			switch impPath {
			case "database/sql", "github.com/jackc/pgx/v5/stdlib":
				if gateSet["go-pgxpool"] {
					isPlatformMigrate := isPlatform && strings.HasPrefix(rel, "migrate/") && !strings.Contains(strings.TrimPrefix(rel, "migrate/"), "/")
					isVerificationExternalSQL := impPath == "database/sql" && modPath == "github.com/StuHelper/stuhelper-verification" &&
						(strings.HasPrefix(rel, "adapters/oracledata/") || strings.HasPrefix(rel, "adapters/tools/oracle-sync/") || strings.HasPrefix(rel, "adapters/boyasync/"))
					if !isPlatformMigrate && !isVerificationExternalSQL {
						pos := fset.Position(imp.Pos())
						out.Errors = append(out.Errors, fmt.Sprintf("GATE-GO-PGXPOOL %s:%d: forbidden import %q; use github.com/jackc/pgx/v5/pgxpool directly", rel, pos.Line, impPath))
					}
				}
			case "github.com/jackc/pgx/v5/pgxpool":
				if local != "_" && local != "." {
					pgxpoolAliases[local] = true
				}
			case "github.com/exaring/otelpgx":
				if local != "_" && local != "." {
					otelpgxAliases[local] = true
				}
			case "github.com/StuHelper/stuhelper-platform/telemetry":
				if local != "_" && local != "." {
					telemetryAliases[local] = true
				}
			case "fmt":
				if local != "_" && local != "." {
					fmtAliases[local] = true
					pureStdAliases[local] = true
				}
			case "crypto/sha256", "encoding/hex", "encoding/base64", "strconv", "strings", "bytes", "errors":
				if local != "_" && local != "." {
					pureStdAliases[local] = true
				}
			case "encoding/json":
				if local != "_" && local != "." {
					jsonAliases[local] = true
				}
			case "github.com/StuHelper/stuhelper-platform/transport":
				if local != "_" && local != "." {
					transportAliases[local] = true
				}
			case "github.com/StuHelper/stuhelper-platform/outbox":
				out.ImportsPlatformOutbox = true
			case "github.com/StuHelper/stuhelper-platform/cache":
				if local != "_" && local != "." {
					cacheAliases[local] = true
				}
			}
		}

		if gateSet["go-pgxpool"] && !isTestHelperPath(rel) {
			if len(pgxpoolAliases) > 0 {
				ast.Inspect(f, func(n ast.Node) bool {
					if call, ok := n.(*ast.CallExpr); ok {
						if isSelectorCall(call, pgxpoolAliases, "New") || isSelectorCall(call, pgxpoolAliases, "NewWithConfig") {
							callsPgxpoolNew = true
							return false
						}
					}
					return true
				})
			}
			if hasUnshadowedPackageCall(f, otelpgxAliases) || hasUnshadowedPackageCall(f, telemetryAliases) {
				usesOtelPgx = true
			}
		}

		if gateSet["go-outbox"] {
			ast.Inspect(f, func(n ast.Node) bool {
				switch node := n.(type) {
				case *ast.Ident:
					if node.Name == "DiagnosticHook" {
						pos := fset.Position(node.Pos())
						out.Errors = append(out.Errors, fmt.Sprintf("GATE-GO-OUTBOX %s:%d: forbidden private DiagnosticHook; use OpenTelemetry Go SDK", rel, pos.Line))
					} else if forbiddenOutboxIdents[node.Name] {
						pos := fset.Position(node.Pos())
						out.Errors = append(out.Errors, fmt.Sprintf("GATE-GO-OUTBOX %s:%d: legacy PendingOutbox/ConfirmOutbox polling port is forbidden; drive delivery exclusively via stuhelper-platform/outbox Queue.RelayBatch", rel, pos.Line))
					}
				case *ast.BasicLit:
					if !isPlatform && node.Kind == token.STRING {
						if s, ok := evalStringExpr(node, consts); ok && legacyOutboxNotifyRe.MatchString(s) {
							pos := fset.Position(node.Pos())
							out.Errors = append(out.Errors, fmt.Sprintf("GATE-GO-OUTBOX %s:%d: duplicate private pg_notify *_outbox channel is forbidden; let stuhelper-platform/outbox Queue.Enqueue notify", rel, pos.Line))
						}
					}
				case *ast.CallExpr:
					if !(isPlatform && strings.HasPrefix(rel, "outbox/")) {
						if sel, ok := node.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "RelayBatch" {
							out.UsesOutboxRelayBatch = true
						}
					}
				}
				return true
			})
		}

		if gateSet["go-etag"] {
			if hasUnshadowedPackageCall(f, cacheAliases) || (isPlatform && strings.HasPrefix(rel, "cache/")) {
				out.UsesPlatformCache = true
			}
			isPlatformTransport := isPlatform && (strings.HasPrefix(rel, "transport/") || strings.HasPrefix(rel, "cache/"))
			inHTTP := !isPlatformTransport && (strings.Contains(rel, "httpapi/") || strings.Contains(rel, "app/") || len(transportAliases) > 0 || len(cacheAliases) > 0)
			if inHTTP {
				ast.Inspect(f, func(n ast.Node) bool {
					switch fn := n.(type) {
					case *ast.FuncDecl:
						out.Errors = append(out.Errors, checkDoubleMarshal(fn.Recv, fn.Type.Params, fn.Body, jsonAliases, transportAliases, pureStdAliases, rel, fset)...)
					case *ast.FuncLit:
						out.Errors = append(out.Errors, checkDoubleMarshal(nil, fn.Type.Params, fn.Body, jsonAliases, transportAliases, pureStdAliases, rel, fset)...)
					}
					return true
				})
			}
		}

		if gateSet["go-sqlc"] {
			isPlatformSQLInfra := isPlatform && (strings.HasPrefix(rel, "migrate/") || strings.HasPrefix(rel, "outbox/"))
			if !isPlatformSQLInfra {
				walkSqlc(f, cloneMap(consts), fmtAliases, rel, fset, &out.Errors)
			}
		}
	}

	if gateSet["go-pgxpool"] && callsPgxpoolNew && !usesOtelPgx {
		out.Errors = append(out.Errors, "GATE-GO-PGXPOOL: pgxpool opened without otelpgx tracing instrumentation")
	}

	enc := json.NewEncoder(os.Stdout)
	if err := enc.Encode(out); err != nil {
		fmt.Fprintf(os.Stderr, "encode error: %v\n", err)
		os.Exit(1)
	}
}
