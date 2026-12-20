// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with GetText
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

// Copyright 2026 John Maloney, Bernat Romagosa, and Jens Mönig

// libraryinfo.js - Dialog for displaying library properties

// Bernat Romagosa, 2026

class LibraryInfoWindow extends FloatingWindow {
	constructor(library, forEditing = IDE.isDevMode()) {
		const contents = newDiv();
		// a read-only window is closed from its title bar
		const buttons = forEditing ? [
			{ label: 'Save', action: onSave, closesWindow: true },
			{ label: 'Cancel', action: ()=>{}, closesWindow: true }
		] : null;
		super({
			title: library.moduleName,
			body: contents,
			buttons: buttons,
			height: forEditing ? 520 : 420,
			width: 420,
			resizable: forEditing,
			className: ['--library', forEditing ? '--editing' : '--not-editing']
		});
		this.cachedLibraryName = library.moduleName;
		this.library = library;
		this.forEditing = forEditing;
		this.fields = {};
		contents.replaceWith(this.bodyDiv());

		function onSave() { this.saveChanges(); };
	}

	saveChanges() {
		Object.keys(this.fields).forEach(fieldName => {
			this.library[fieldName] =
				this.extractInputValue(fieldName, this.fields[fieldName]);
		});
		// library may have changed, we should update the library map in the project
		let map = MB_editor.project.libraries;
		map.set(this.library.moduleName, map.get(this.cachedLibraryName));
		if (this.cachedLibraryName !== this.library.moduleName) {
			// if lib name has changed, we need to remove the old library from the map
			map.delete(this.cachedLibraryName);
		}
		MB_editor.updateLibraryList();
	}

	extractInputValue(selector, input) {
		if (['moduleName', 'author', 'description'].includes(selector)) {
			return input.value;
		} else if (selector == 'version') {
			return input.value.split('.').map(part => parseInt(part));
		} else if (selector == 'dependencies') {
			let list = input.querySelector('.window__library-dependencies-list');
			return list ?
				Array.from(list.children)
					.filter(element => element.hasAttribute('data-value'))
					.map(element => element.getAttribute('data-value')) :
				[];
		} else if (selector == 'moduleCategory') {
			return input.getAttribute('data-value');
		}
	}

	bodyDiv() {
		let div = newDiv();
		div.classList.add('window__library');

		div.appendChild(this.fieldFor('moduleName'));
		div.appendChild(this.fieldFor('description'));

		let fieldGroup = newDiv('window__library-blocks-row');
		fieldGroup.appendChild(this.fieldFor('author'));
		fieldGroup.appendChild(this.fieldFor('version'));
		div.appendChild(fieldGroup);

		fieldGroup = newDiv('window__library-blocks-row');
		fieldGroup.appendChild(this.fieldFor('dependencies'));
		fieldGroup.appendChild(this.fieldFor('moduleCategory'));
		div.appendChild(fieldGroup);

		return div;
	}

	fieldFor(selector) {
		let field = newDiv('window__library-block');
		let title = newElement('h3');
		let label = newLabel(this.labelFor(selector));
		title.appendChild(label);

		let input =
			['moduleName', 'author'].includes(selector) ?
				this.textInput(selector) :
				this[selector + 'Input']();

		field.classList.add(`--${selector}`);

		field.appendChild(title);
		field.appendChild(input);
		this.fields[selector] = input;
		return field;
	}

	// BERNAT & JOHN:
	// - Review this
	// - Switch 'input' to 'value'?
	textInput(selector, value) {
		let input;
		if (this.forEditing) {
			input = document.createElement('input');
			input.type = 'text';
			input.value = value ?? this.library[selector];
		} else {
			input = newDiv();
			input.innerHTML = `<l->${value ?? this.library[selector]}</l->`;
		}
		input.setAttribute('data-undraggable', true);
		input.classList.add('window__input');
		input.readOnly = !this.forEditing;
		return input;
	}

	// BERNAT & JOHN:
	// - Review this
	// - Switch 'input' to 'value'?
	descriptionInput() {
		let textarea;
		if (this.forEditing) {
			textarea = document.createElement('textarea');
			textarea.textContent = this.library.description;
		} else {
			textarea = newDiv();
			textarea.innerHTML = marked.parse(this.library.description);
		}
		textarea.setAttribute('data-undraggable', true);
		return textarea;
	}

	versionInput() {
		return this.textInput('version', this.library.version.join('.'));
	}

	dependenciesInput() {
		let div = newDiv('window__library-dependencies');

		if (this.library.dependencies.length) {
			let list = newElement('ul', 'window__library-dependencies-list');
			this.library.dependencies.forEach(dep => {
				let li = document.createElement('li');
				li.innerText = this.parseLibName(dep);
				li.setAttribute('data-value', dep);
				list.appendChild(li);
			});
			div.appendChild(list);

		} else {
			let text = newLabel('None');
			div.appendChild(text);
		}

		if (this.forEditing) {
			let actionsContainer = newDiv('window__library-dependencies-actions');

			let addButton = document.createElement('button');
			let removeButton = document.createElement('button');
			addButton.classList.add('button-rounded');
			addButton.innerText = 'Add';
			addButton.onclick = (event) => this.addDependency(event);
			removeButton.classList.add('button-rounded');
			removeButton.innerText = 'Remove';
			removeButton.onclick = (event) => {
				this.removeDependency(event, removeButton);
			};

			actionsContainer.appendChild(addButton);
			actionsContainer.appendChild(removeButton);
			div.appendChild(actionsContainer);
		}
		return div;
	}

	parseLibName(libPath) {
		if (libPath[0] == '_') {
			// if it's an implementation library, remove the underscore first
			return libPath.substr(1);
		} else if (libPath.match(/http.*\/.*.ubl/)) {
			// if it's a URL, keep only the file name without extension
			return unescape(libPath.replace(/http.*\/(.*)\.ubl/, '$1'));
		} else {
			// otherwise it must be a built-in library
			return libPath;
		}
	}

	addDependency(event) {
		FloatingWindow.prompt(
			'Dependency name or URL?',
			localized(`If you are adding a library that\'s built into MicroBlocks, you
				can just enter its name.`) +
				localized(`If the library is hosted online, please input its full URL`),
			(depName) => {
				if (!this.library.dependencies.includes(depName)) {
					this.library.dependencies.push(depName);
					this.rebuildDependencyInput();
				}
			},
			() => {}
		);
	}

	removeDependency(event, trigger) {
		Menus.popUpFromDescriptor(
			{
				selector: 'removeLibraryDependency',
				type: 'context',
				items: this.library.dependencies.map(depName => {
					return {
						label: depName,
						action: () => {
							this.library.dependencies.splice(
								this.library.dependencies.indexOf(depName),
								1
							);
							this.rebuildDependencyInput();
						}
					}
				})
			},
			trigger, // triggerElement
			null, // target
			event
		);
	}

	rebuildDependencyInput() {
		// first build the new dependencies view
		let newDepInput = this.dependenciesInput();
		// then replace the current DOM element with the new view
		this.fields.dependencies.replaceWith(newDepInput);
		// then store the new view into the fields dictionary
		this.fields.dependencies = newDepInput;
	}

	moduleCategoryInput() {
		let button = newElement('button');
		button.setAttribute('data-value', this.library.moduleCategory);
		button.classList.add('window__library-color-button');
		button.classList.add('--' + slugify(this.library.moduleCategory));

		// Button only in editing mode
		if (!this.forEditing) return button;

		button.onclick = (event) => {
			Menus.popUpFromDescriptor(
				{
					selector: 'categoryColor',
					type: 'context',
					items: Categories.categoryNames().map(catName => {
						let item = newDiv('menu__button-color'),
							color = newDiv('menu__button-color-sample'),
							label = newElement('l-'),
							colorSlug = slugify(catName);

						color.classList.add(`--${colorSlug}`);
						label.innerText = 'cat;' + catName;
						item.appendChild(color);
						item.appendChild(label);

						return {
							label: item,
							action: () => {
								this.library.moduleCategory = catName;
								this.rebuildModuleCategoryInput();
							}
						}
					})
				},
				button,
				null, // target
				event
			);
		};
		return button;
	}

	rebuildModuleCategoryInput() {
		// see rebuildDependencyInput
		let newModuleInput = this.moduleCategoryInput();
		this.fields.moduleCategory.replaceWith(newModuleInput);
		this.fields.moduleCategory = newModuleInput;
	}

	labelFor(selector) {
		return {
			moduleName: 'Library Name',
			description: 'Description',
			author: 'Author',
			version: 'Version',
			dependencies: 'Dependencies',
			moduleCategory: 'Category'
		}[selector];
	}
}

customElements.define('libinfo-', LibraryInfoWindow);
