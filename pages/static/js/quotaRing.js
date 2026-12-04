/**
 * SVG progress ring shared by the composer meter and the Copilot tab. Its
 * colour comes from the nearest --quota-color, set by a .quota-level-* class.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

function ringCircle(center, radius, strokeWidth, className) {
    const circle = document.createElementNS(SVG_NS, 'circle');
    circle.setAttribute('class', className);
    circle.setAttribute('cx', String(center));
    circle.setAttribute('cy', String(center));
    circle.setAttribute('r', String(radius));
    circle.setAttribute('stroke-width', String(strokeWidth));
    return circle;
}

/** A ring filled to `percent` (0 to 100). A zero ring draws only its track. */
export function buildRing(percent, size, strokeWidth) {
    if (!(size > 0) || !(strokeWidth > 0) || strokeWidth * 2 >= size) {
        throw new RangeError('Invalid quota ring size: ' + size + ' / ' + strokeWidth);
    }
    const clamped = Math.min(100, Math.max(0, Number(percent) || 0));
    const center = size / 2;
    const radius = (size - strokeWidth) / 2;

    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'quota-ring');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 ' + size + ' ' + size);
    svg.setAttribute('aria-hidden', 'true');
    svg.appendChild(ringCircle(center, radius, strokeWidth, 'quota-ring-track'));
    if (clamped === 0) return svg;

    const length = 2 * Math.PI * radius;
    const fill = ringCircle(center, radius, strokeWidth, 'quota-ring-fill');
    fill.setAttribute('stroke-dasharray', length.toFixed(2));
    fill.setAttribute('stroke-dashoffset', (length * (1 - clamped / 100)).toFixed(2));
    fill.setAttribute('transform', 'rotate(-90 ' + center + ' ' + center + ')');
    // The draw-in animation starts from an empty ring of this length.
    fill.style.setProperty('--quota-ring-length', length.toFixed(2));
    svg.appendChild(fill);
    return svg;
}
