import { isMap, parseDocument, stringify } from 'yaml'

export const RECIPE_MAX_BYTES = 256 * 1024
export type RecipeIssue = { key: 'required' | 'tooLarge' | 'invalid' | 'mapping'; line?: number; column?: number }

/** Syntax only: the execution backend remains the recipe semantic authority.
 * Never include parser snippets: recipes may contain private environment values. */
export function recipeIssue(text: string): RecipeIssue | null {
  if (!text.trim()) return { key: 'required' }
  if (new TextEncoder().encode(text).length > RECIPE_MAX_BYTES) return { key: 'tooLarge' }
  const document = parseDocument(text)
  const error = document.errors[0]
  if (error) return { key: 'invalid', line: error.linePos?.[0]?.line ?? 1, column: error.linePos?.[0]?.col ?? 1 }
  if (!isMap(document.contents)) return { key: 'mapping' }
  return null
}

export function hasRecipe(recipe: unknown): recipe is Record<string, unknown> {
  return !!recipe && typeof recipe === 'object' && !Array.isArray(recipe) && Object.keys(recipe).length > 0
}

/** History contains normalized recipe data; original comments are not stored upstream. */
export function savedRecipeYaml(recipe: unknown): string {
  return hasRecipe(recipe) ? stringify(recipe, { lineWidth: 0, aliasDuplicateObjects: false }) : ''
}
