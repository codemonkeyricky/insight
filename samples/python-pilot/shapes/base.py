from abc import ABC, abstractmethod
from typing import Protocol


class Drawable(Protocol):
    def draw(self): ...


class Shape(ABC):
    @abstractmethod
    def area(self): ...
