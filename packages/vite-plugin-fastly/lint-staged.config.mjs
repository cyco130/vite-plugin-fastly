export default {
	"**/*.ts?(x)": [
		() => "tsc -b --noEmit",
		"oxlint --deny-warnings --no-error-on-unmatched-pattern",
	],
	"*": "oxfmt --no-error-on-unmatched-pattern",
};
