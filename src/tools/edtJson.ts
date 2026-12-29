// EDT embeds pretty-printed Gson as a string in a tool result. Its escapes
// have to survive serialization of the outer JSON request.
export function edtJson(value: unknown) {
  return JSON.stringify(value, null, 2)
    .replace(/[<>&='\u2028\u2029]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}
