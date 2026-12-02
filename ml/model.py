"""EfficientNet-B2 classifier with a spatial class activation map output."""

import torch
import torch.nn.functional as F
from torch import nn
import timm


CLASSES = [
    "Pothole", "Garbage / Waste", "Streetlight", "Water Leakage",
    "Damaged Road", "Open Manhole", "Broken Traffic Signal", "Fallen Tree",
    "Blocked Drain", "Damaged Public Bench", "Exposed Electrical Wiring",
    "Non-Civic",
]
IMAGE_SIZE = 260
MEAN = [0.485, 0.456, 0.406]
STD = [0.229, 0.224, 0.225]
THRESHOLDS = {"min_confidence": 0.60, "min_margin": 0.10, "non_civic": 0.50}


class CivicVisionNet(nn.Module):
    """CAMs describe classifier attention, not a measured defect boundary/depth."""

    def __init__(self, pretrained=False):
        super().__init__()
        self.backbone = timm.create_model(
            "efficientnet_b2", pretrained=pretrained, num_classes=len(CLASSES),
            drop_rate=0.2,
        )

    def forward(self, images):
        features = self.backbone.forward_features(images)
        classifier = self.backbone.get_classifier()
        pooled = features.mean(dim=(2, 3))
        pooled = F.dropout(pooled, p=0.2, training=self.training)
        logits = classifier(pooled)
        cam = F.conv2d(features, classifier.weight[:, :, None, None])
        return logits, cam

    def freeze_backbone(self, frozen=True):
        for parameter in self.backbone.parameters():
            parameter.requires_grad = not frozen
        for parameter in self.backbone.get_classifier().parameters():
            parameter.requires_grad = True

    def set_training_mode(self, frozen=False):
        self.train()
        if frozen:
            # Keep pretrained BatchNorm running statistics fixed during head training.
            self.backbone.eval()
            self.backbone.get_classifier().train()


def metadata(temperature, model_sha256):
    return {
        "schema_version": 1,
        "architecture": "efficientnet_b2",
        "classes": CLASSES,
        "non_civic_index": CLASSES.index("Non-Civic"),
        "input": {
            "name": "input", "size": IMAGE_SIZE, "mean": MEAN, "std": STD,
            "resize": "stretch", "color": "RGB", "layout": "NCHW",
        },
        "outputs": {"logits": "logits", "cam": "cam"},
        "temperature": float(temperature),
        "thresholds": THRESHOLDS.copy(),
        "model_sha256": model_sha256,
        "severity_method": "heuristic CAM activation coverage; not trained severity labels",
    }
