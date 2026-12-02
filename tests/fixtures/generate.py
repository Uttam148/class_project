"""Generate tiny deterministic ONNX fixtures. These are NOT civic classifiers.

Regeneration only: ml/.venv/bin/python tests/fixtures/generate.py
npm test uses the committed fixtures and needs no Python installation.
"""
from pathlib import Path
import hashlib
import json
import numpy as np
import onnx
from onnx import helper, numpy_helper, TensorProto

ROOT = Path(__file__).resolve().parent
CLASSES = [
    'Pothole', 'Garbage / Waste', 'Streetlight', 'Water Leakage', 'Damaged Road',
    'Open Manhole', 'Broken Traffic Signal', 'Fallen Tree', 'Blocked Drain',
    'Damaged Public Bench', 'Exposed Electrical Wiring', 'Non-Civic',
]
weights = np.zeros((3, 12), dtype=np.float32)
weights[0, 0] = weights[1, 11] = weights[2, 1] = 12
cams = np.zeros((1, 12, 4, 4), dtype=np.float32)
for index, count in enumerate([8, 1, 3, 12] * 3):
    cams[0, index].flat[:count] = 1
graph = helper.make_graph([
    helper.make_node('ReduceMean', ['input'], ['rgb'], axes=[2, 3], keepdims=0),
    helper.make_node('MatMul', ['rgb', 'weights'], ['logits']),
    helper.make_node('Identity', ['activation'], ['cam']),
], 'TEST_ONLY_RGB_CHANNEL_FIXTURE', [
    helper.make_tensor_value_info('input', TensorProto.FLOAT, [1, 3, 260, 260]),
], [
    helper.make_tensor_value_info('logits', TensorProto.FLOAT, [1, 12]),
    helper.make_tensor_value_info('cam', TensorProto.FLOAT, [1, 12, 4, 4]),
], [numpy_helper.from_array(weights, 'weights'), numpy_helper.from_array(cams, 'activation')])
model = helper.make_model(graph, opset_imports=[helper.make_opsetid('', 13)], ir_version=8)
onnx.checker.check_model(model)
destination = ROOT / 'rgb_test_only.onnx'
onnx.save(model, destination)
meta = {
    'schema_version': 1, 'architecture': 'efficientnet_b2', 'classes': CLASSES,
    'non_civic_index': 11,
    'input': {'name': 'input', 'size': 260, 'mean': [0, 0, 0], 'std': [1, 1, 1],
              'resize': 'stretch', 'color': 'RGB', 'layout': 'NCHW'},
    'outputs': {'logits': 'logits', 'cam': 'cam'}, 'temperature': 1,
    'thresholds': {'min_confidence': .60, 'min_margin': .10, 'non_civic': .50},
    'model_sha256': hashlib.sha256(destination.read_bytes()).hexdigest(),
    'test_only': 'Deterministic RGB arithmetic, not trained civic recognition',
}
(ROOT / 'model_meta.json').write_text(json.dumps(meta, indent=2) + '\n')
