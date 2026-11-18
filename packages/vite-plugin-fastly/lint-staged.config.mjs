export default {
	"**/*.ts?(x)": [
		() => "tsc -p tsconfig.json --noEmit",
		"eslint --max-warnings 0 --no-warn-ignored",
	],
	"*": "prettier --ignore-unknown --write",
};
