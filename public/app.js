const form = document.getElementById('contact-form');
const statusBox = document.getElementById('form-status');
const yearEl = document.getElementById('year');

if (yearEl) {
  yearEl.textContent = new Date().getFullYear();
}

// Mobile navigation toggle
const navToggle = document.querySelector('.nav-toggle');
const mainNav = document.getElementById('main-nav');

if (navToggle && mainNav) {
  navToggle.addEventListener('click', () => {
    const isOpen = mainNav.classList.toggle('open');
    navToggle.setAttribute('aria-expanded', String(isOpen));
    navToggle.setAttribute('aria-label', isOpen ? 'Close navigation menu' : 'Open navigation menu');
  });

  mainNav.addEventListener('click', (event) => {
    if (event.target.closest('a')) {
      mainNav.classList.remove('open');
      navToggle.setAttribute('aria-expanded', 'false');
      navToggle.setAttribute('aria-label', 'Open navigation menu');
    }
  });
}

// Services menu: close it after a choice, an outside click, or Escape
const navMenu = document.querySelector('.nav-menu');

if (navMenu) {
  document.addEventListener('click', (event) => {
    if (!navMenu.contains(event.target) || event.target.closest('.nav-menu a')) navMenu.open = false;
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && navMenu.open) {
      navMenu.open = false;
      navMenu.querySelector('summary').focus();
    }
  });
}

// Show only the fields for the chosen customer type. Hidden fields are also
// disabled, which keeps them out of validation and the submitted data.
function applyCustomerType(type) {
  form.elements.customerType.value = type;
  form.querySelectorAll('[data-for]').forEach((group) => {
    const active = group.dataset.for === type;
    group.hidden = !active;
    group.querySelectorAll('input, select').forEach((field) => { field.disabled = !active; });
  });
}

function setFieldError(field, message) {
  const errorId = `${field.id}-error`;
  let note = document.getElementById(errorId);
  if (!message) {
    if (note) note.remove();
    field.removeAttribute('aria-invalid');
    field.removeAttribute('aria-describedby');
    return;
  }
  if (!note) {
    note = document.createElement('span');
    note.id = errorId;
    note.className = 'field-error';
    field.after(note);
  }
  note.textContent = message;
  field.setAttribute('aria-invalid', 'true');
  field.setAttribute('aria-describedby', errorId);
}

function clearFieldErrors() {
  form.querySelectorAll('[aria-invalid]').forEach((field) => setFieldError(field, ''));
}

// Marks each named field and returns true if at least one could be shown.
function showFieldErrors(errors) {
  let first = null;
  Array.from(form.elements).forEach((field) => {
    if (!field.id || field.disabled || !errors[field.name]) return;
    setFieldError(field, errors[field.name]);
    first = first || field;
  });
  if (first) first.focus();
  return Boolean(first);
}

// Same rules and messages as the server (controllers/contactController.js and
// utils/quoteDetails.js). Keep them in step; test/quote-form.test.js checks this.
function formatError(name, rawValue) {
  const value = rawValue.trim();
  if (name === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return 'A valid email is required.';
  if (name === 'phone' && value && value.replace(/\D/g, '').length < 7) return 'Phone number looks incomplete.';
  if (
    name === 'postalCode' &&
    !/^[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z]\d[ABCEGHJ-NPRSTV-Z]\d$/.test(value.toUpperCase().replace(/[\s-]/g, ''))
  ) {
    return 'Enter a valid postal code, such as K1A 0B1.';
  }
  return '';
}

function findFieldErrors() {
  const errors = {};
  Array.from(form.elements).forEach((field) => {
    if (!field.id || field.disabled || !field.willValidate) return;
    if (field.required && !field.value.trim()) errors[field.name] = 'This field is required.';
    else {
      const message = formatError(field.name, field.value);
      if (message) errors[field.name] = message;
    }
  });
  return errors;
}

if (form) {
  form.addEventListener('change', (event) => {
    if (event.target.name === 'customerType') {
      clearFieldErrors();
      setStatus('', '');
      applyCustomerType(event.target.value);
    }
  });
  form.addEventListener('input', (event) => {
    if (event.target.hasAttribute('aria-invalid')) setFieldError(event.target, '');
  });
}

// The only texts a link may put in the details box (/?details=...#quote)
const DETAILS_PREFILLS = ['Subcontracting enquiry', 'Post-construction cleaning', 'RFP / RFQ submission'];

// Pre-select a service when arriving from a service card (/?service=...#quote)
if (form) {
  const params = new URLSearchParams(window.location.search);
  const serviceParam = params.get('service');
  const facilityParam = params.get('facility');
  const facilitySelect = form.elements.facilityType;
  applyCustomerType(facilityParam || serviceParam === 'Commercial Cleaning' ? 'commercial' : 'residential');
  if (facilityParam && Array.from(facilitySelect.options).some((option) => option.value === facilityParam)) {
    facilitySelect.value = facilityParam;
  }
  const detailsParam = params.get('details');
  if (DETAILS_PREFILLS.includes(detailsParam)) form.elements.message.value = detailsParam;
  const serviceSelect = form.querySelector('select[name="service"]');

  if (serviceParam && serviceSelect) {
    const matchingOption = Array.from(serviceSelect.options).find(
      (option) => option.value === serviceParam
    );
    if (matchingOption) {
      serviceSelect.value = matchingOption.value;
    }
  }
}

// Checkbox groups share one name, so they are collected as a list.
function buildPayload(formData) {
  const payload = Object.fromEntries(formData.entries());
  const requiredServices = formData.getAll('requiredServices');
  if (requiredServices.length) payload.requiredServices = requiredServices;
  return payload;
}

function setStatus(message, type) {
  if (!statusBox) return;
  statusBox.textContent = message;
  statusBox.className = `form-status ${type}`;
}

if (form) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();

    clearFieldErrors();
    if (showFieldErrors(findFieldErrors())) {
      setStatus('Please fix the highlighted fields.', 'error');
      return;
    }

    const payload = buildPayload(new FormData(form));

    const submitButton = form.querySelector('button[type="submit"]');
    const originalButtonText = submitButton ? submitButton.textContent : '';
    if (submitButton) {
      submitButton.disabled = true;
      submitButton.textContent = 'Sending...';
    }

    setStatus('', '');

    try {
      const response = await fetch('/api/contact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const result = await response.json().catch(() => ({}));

      if (!response.ok) {
        const marked = result?.errors && showFieldErrors(result.errors);
        const message = marked
          ? 'Please fix the highlighted fields.'
          : result?.errors
          ? Object.values(result.errors).join(' ')
          : result?.error || 'Please check your form and try again.';
        setStatus(message, 'error');
        return;
      }

      setStatus('Thank you! Your quote request has been submitted successfully.', 'success');
      const customerType = form.elements.customerType.value;
      form.reset();
      applyCustomerType(customerType);
    } catch (error) {
      console.error('Submission failed:', error);
      setStatus('Something went wrong while submitting your request. Please try again later.', 'error');
    } finally {
      if (submitButton) {
        submitButton.disabled = false;
        submitButton.textContent = originalButtonText;
      }
    }
  });
}
