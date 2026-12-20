// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with GetText
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

// Copyright 2025 John Maloney, Bernat Romagosa, and Jens Mönig

// windows.js - Floating windows for the IDE

// Bernat Romagosa, 2025

class FloatingWindow extends HTMLElement {
	constructor(descriptor) {
		super();
		this.x = 0;
		this.y = 0;

		let lastX = 0, lastY = 0; // for resize purposes

		// Min and max size
		this.minWidth = descriptor.minWidth ?? 240;
		this.minHeight = descriptor.minHeight ?? 150;
		this.style.minWidth = this.minWidth + 'px';
		this.style.minHeight = this.minHeight + 'px';

		if (descriptor.width) { this.width = descriptor.width; }
		if (descriptor.height) { this.height = descriptor.height; }

		if (!this.width) {
			this.width = this.minWidth;
			this.height = this.minHeight;
		}

		this.style.width = this.width + 'px';
		this.style.height = this.height + 'px';

		this.onResize = descriptor.onResize;
		this.onClose = descriptor.onClose;
		this.onOpen = descriptor.onOpen;
		this.target = descriptor.target;

		if (descriptor.id) { this.id = descriptor.id; }
		if (descriptor.className) {
			let classes = Array.isArray(descriptor.className)
				? descriptor.className : [descriptor.className];

			this.classList.add(...classes);
		}

		// Window Top
		if (typeof descriptor.title == 'string') {
			let windowTop = newDiv('window__top');
			let windowTitle = document.createElement('h2');
			let windowClose = document.createElement('button');

			windowTitle.classList.add('window__title');
			windowClose.classList.add('window__close');
			windowClose.setAttribute('data-undraggable', true);

			windowTitle.appendChild(newLabel(descriptor.title));
			fetch('img/icon-close--16x16.svg')
				.then(res => res.text())
				.then(text => windowClose.innerHTML = text);

			windowTop.appendChild(windowTitle);
			windowTop.appendChild(windowClose);
			this.append(windowTop);
		}


		// Window Body
		let windowBody = newDiv('window__body');

		if (descriptor.body) {
			if (typeof descriptor.body == 'string') {
				windowBody.innerHTML = descriptor.body;
			} else if (typeof descriptor.body == 'object') { // assume DOM element
				windowBody.append(descriptor.body);
			}
		}

		if (descriptor.input) {
			let input = descriptor.input.multiline ?
				document.createElement('textarea') :
				document.createElement('input');
			input.classList.add('window__input');
			input.type = descriptor.input.type ?? 'text';
			input.value = descriptor.input.defaultValue ?? '';
			input.placeholder = descriptor.input.placeholder ?? '';
			input.onfocus = () => { MB.delegateKeyboardEvents = true; };
			input.onblur = () => { MB.delegateKeyboardEvents = false; };
			windowBody.append(input);
			this.promptInput = input;
		}
		this.append(windowBody);


		// Buttons
		if (descriptor.buttons) {
			let windowButtons = newDiv('window__buttons');

			descriptor.buttons.forEach(buttonDescriptor => {
				windowButtons.append(
					newButton(
						buttonDescriptor.label,
						() => {
							let value;
							if (descriptor.input) {
								value = windowBody.querySelector('.window__input').value;
							}
							buttonDescriptor.action.call(this, value);
							if (buttonDescriptor.closesWindow) { this.remove(); }
							MB.delegateKeyboardEvents = false;
						}
					)
				);
			});

			windowButtons.children[0].classList.add('--default');
			this.append(windowButtons);
		}


		// Resize
		if (descriptor.resizable) {
			let handle = document.createElement('button');
			handle.classList.add('window__resize');
			handle.setAttribute('data-undraggable', true);
			handle.onpointerdown = resizeMouseDown;

			let myself = this;

			function resizeMouseDown(e) {
				e = e || window.event;
				e.preventDefault();
				lastX = e.clientX;
				lastY = e.clientY;
				document.onpointerup = endResize;
				document.onpointermove = resize;
			}

			function resize(e) {
				e = e || window.event;
				e.preventDefault();

				let newX = e.clientX,
					newY = e.clientY,
					newWidth = Math.max(
						myself.minWidth,
						myself.width + (newX - lastX)
					),
					newHeight = Math.max(
						myself.minHeight,
						myself.height + (newY - lastY)
					);

				myself.setSize(newWidth, newHeight);
			}

			function endResize(e) {
				myself.setSize(
					parseInt(myself.style.width),
					parseInt(myself.style.height),
					true);
				document.onpointerup = null;
				document.onpointermove = null;
			}

			this.append(handle);
		}
	}

	setSize(newWidth, newHeight, endResize) {
		this.style.width = newWidth + 'px';
		this.style.height = newHeight + 'px';
		if (this.onResize) {
			this.onResize.call(this.target, newWidth, newHeight);
		}
		if (endResize) {
			this.width = newWidth;
			this.height = newHeight;
		}
	}

	popUp() {
		document.body.append(this);
		// first button is always the OK button
		let defaultButton = this.querySelector('.window__buttons button');
		this.onkeydown = (e) => {
			if (e.key == 'Enter' && defaultButton && e.target.tagName != 'TEXTAREA') {
				defaultButton.click();
				e.preventDefault();
			} else if (e.key == 'Escape') {
				this.remove();
			}
		}

		if (this.querySelector('.window__input')) {
			this.querySelector('.window__input').focus();
			// a prompt's default is selected, so typing replaces it
			if (this.promptInput) { this.promptInput.select(); }
		} else if (this.querySelector('.window__buttons button')) {
			this.querySelector('.window__buttons button').focus();
		}

		if (this.onOpen) { this.onOpen.call(this.target); }
	}


	connectedCallback() {
		this.classList.add('window', '--can-drag-through');

		// Events
		this.addEventListener('mousedown', this.startDragging);
		this.addEventListener('mouseup', this.stopDragging);
		this.addEventListener('mousemove', this.drag);
		makeDraggable(this);
		this.querySelector('.window__close').onclick = () => { this.remove(); };

		// Position
		this.x = window.innerWidth / 2 - this.clientWidth / 2;
		this.y = window.innerHeight / 2 - this.clientHeight / 2;
		this.style.left = this.x + "px";
		this.style.top = this.y + "px";
	}

	disconnectedCallback() {
		if (this.onClose) { this.onClose.call(this.target); }
	}
}

customElements.define('win-', FloatingWindow);

function makeDraggable (element) {
	// taken from w3schools (https://www.w3schools.com/howto/howto_js_draggable.asp)
	var lastX = 0, lastY = 0;

	if (!window.maxZIndex) {
		window.maxZIndex = 999;
	};

	maxZIndex++;
	element.style.zIndex = maxZIndex;

	element.onpointerdown = dragMouseDown;

	function dragMouseDown(e) {
		e = e || window.event;
		if (!e.target.closest('[data-undraggable]')) {
			element.style.cursor = 'grabbing';
			e.preventDefault();
			// get the mouse cursor position at startup:
			lastX = e.clientX;
			lastY = e.clientY;
			document.onpointerup = endElementDrag;
			// call a function whenever the cursor moves:
			document.onpointermove = elementDrag;
		}
	};

	function elementDrag(e) {
		e = e || window.event;
		e.preventDefault();

		maxZIndex++;
		element.style.zIndex = maxZIndex;

		// edge positions, offset by 50 to make sure we don't lose the window
		var maxX = document.querySelector('.ide').clientWidth - 50,
			maxY = document.querySelector('.ide').clientHeight - 50,
			minX = (element.clientWidth - 50) * -1,
			minY = (element.clientHeight - 50) * -1;

		// calculate the new cursor position:
		var newX = Math.round(element.offsetLeft + (e.clientX - lastX)),
			newY = Math.round(element.offsetTop + (e.clientY - lastY));

		// constrain top left corner to be at least partially on screen
		newX = (newX < minX) ? minX : ((newX < maxX) ? newX : maxX);
		newY = (newY < minY) ? minY : ((newY < maxY) ? newY : maxY);
		lastX = e.clientX;
		lastY = e.clientY;
		// set the element's new position:
		element.style.left = newX + "px";
		element.style.top = newY + "px";
		if (!element.classList.contains('--is-dragged')) {
			element.classList.add('--is-dragged');
		}
	};

	function endElementDrag() {
		// stop moving when mouse button is released:
		document.onpointerup = null;
		document.onpointermove = null;
		if (MB.boardie) {
			var r = element.getBoundingClientRect();
			MB.boardie.position = { x: r.x, y: r.y }; // record final position
		}
		element.classList.remove('--is-dragged');
		element.style.cursor = 'grab';
	};
};


// Generic Window Definitions

FloatingWindow.inform = function (title, text, onAccept) {
	let win = new FloatingWindow({
		title: title ?? 'Information',
		body: GetText.localize(text),
		buttons: [{ label: 'Ok', action: onAccept ?? (()=>{}), closesWindow: true }],
		width: 320,
		resizable: false,
		className: '--inform'
	});
	win.popUp();
	return win;
};

FloatingWindow.confirm =
	function (title, text, onAccept, onCancel, yesLabel, noLabel)
{
	let win = new FloatingWindow({
		title: title ?? 'Confirm',
		body: text ? GetText.localize(text) : '',
		buttons: [
			{ label: yesLabel ?? 'Yes', action: onAccept, closesWindow: true },
			{ label: noLabel ?? 'No', action: onCancel, closesWindow: true }
		],
		width: 320,
		resizable: false,
		className: '--confirm'
	});
	win.popUp();
	return win;
};

FloatingWindow.prompt =
	function (title, text, onAccept, onCancel, input, defaultValue, editRule)
{
	let inputDescriptor =
		input ?? {
			type: 'text',
			placeholder: null,
			defaultValue: defaultValue,
			multiline: editRule == 'editable'
		};
	let win = new FloatingWindow({
		title: title ?? 'Input',
		body: text ? GetText.localize(text) : '',
		buttons: [
			{ label: 'Ok', action: onAccept, closesWindow: true },
			{ label: 'Cancel', action: onCancel, closesWindow: true }
		],
		width: 320,
		input: inputDescriptor,
		resizable: true,
		className: '--prompt'
	});
	win.popUp();
	return win;
};

FloatingWindow.workspace = function(title, text) {
	let textarea = document.createElement('textarea');
	textarea.textContent = text ?? '';
	textarea.setAttribute('data-undraggable', true); // allow selecting text
	let win = new FloatingWindow({
		title: title ?? 'Workspace',
		body: textarea,
		resizable: true,
		className: '--workspace'
	});
	win.popUp();
	// we can't know the scroll height until the window has popped up.
	// A text taller than the page scrolls inside a window that fits on it.
	let height = Math.min(textarea.scrollHeight + 56, window.innerHeight - 20);
	win.setSize(win.width, height, true);
	win.y = Math.min(win.y, window.innerHeight - height - 10);
	win.style.top = win.y + 'px';
	return win;
};


// Specific Window Definitions

FloatingWindow.about = async function() {
	let ideVersion = await MB_editor.readVersionFile();
	let vmVersion = MB_connection.vmVersion;
	let vmVersionReport = '\n';
	if (vmVersion) { vmVersionReport = ` (Firmware v${vmVersion})<br><br>`; }
	let text = `<b>MicroBlocks v${ideVersion} ${vmVersionReport}</b>`;
	text += '<br><br>';
	text += GetText.localize(
		'about;by %1, %2 & %3.',
		'John Maloney',
		'Bernat Romagosa',
		'Jens Mönig'
	);
	text += '<br><br>';
	text += GetText.localize(
		'More info at %1',
		'<a target="blank" ' +
			'href="https://microblocks.fun">https://microblocks.fun</a>'
	);
	FloatingWindow.inform('About MicroBlocks', text);
};


// Events

document.addEventListener(
	'window.inform',
	(e) => {
		let descriptor = e.detail.value;
		FloatingWindow.inform(
			descriptor.title,
			descriptor.text,
			() => { MB.apiResponses[descriptor.id] = JSON.stringify(true); }
		);
	}
);

document.addEventListener(
	'window.confirm',
	(e) => {
		let descriptor = e.detail.value,
			win = FloatingWindow.confirm(
			descriptor.title,
			descriptor.text,
			() => { MB.apiResponses[descriptor.id] = JSON.stringify(true); },
			() => { MB.apiResponses[descriptor.id] = JSON.stringify(false); },
			descriptor.yesLabel,
			descriptor.noLabel,
		);
	}
);

document.addEventListener(
	'window.prompt',
	(e) => {
		let descriptor = e.detail.value,
			win = FloatingWindow.prompt(
			descriptor.title,
			descriptor.text,
			(value) => { MB.apiResponses[descriptor.id] = JSON.stringify(value); },
			() => { MB.apiResponses[descriptor.id] = JSON.stringify(null); },
			null, // default input
			descriptor.default,
			descriptor.editRule
		);
	}
);

document.addEventListener(
	'window.workspace',
	(e) => {
		let descriptor = e.detail.value,
			win = FloatingWindow.workspace(descriptor.title, descriptor.text);
	}
);
